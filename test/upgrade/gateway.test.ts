// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The running gateway an upgrade meets: which ports it uses, how it's asked if it's busy, and how it restarts. */
import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import * as audit from "../../src/audit/audit.ts"
import { loadRoot } from "../../src/catalog/feed.ts"
import * as root from "../../src/root/root.ts"
import { backendPorts } from "../../src/runtime/ports.ts"
import { errorText } from "../../src/shared/errors.ts"
import { emptyConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { classifyGateway } from "../../src/upgrade/decide.ts"
import {
  gatewayActivity,
  gatewayFacts,
  managedOps,
  provenGatewayURL,
  ReadyWait,
  waitGatewayIdle
} from "../../src/upgrade/gateway.ts"
import { type Cli, configuredRoot, run, sandbox, writeOwner } from "../cmd/harness.ts"
import { selectChat, tinyChat } from "../cmd/models.ts"
import { cleanupStack } from "../fixture.ts"
import { serveWith } from "./helpers.ts"

const box = sandbox()
const undo = cleanupStack()
afterEach(undo.run)

const failureOf = async (e: Parameters<typeof run>[0]) => {
  const r = await run(Effect.result(e))
  return Result.isFailure(r) ? errorText(r.failure) : "succeeded"
}

const ALL = ["llm", "stt", "tts", "image", "video"]
const using = (kinds: ReadonlyArray<string>) => ({
  ...emptyConfig(),
  llmPort: 18000,
  sttPort: 18001,
  selected: Object.fromEntries(kinds.map((kind) => [kind, [`some-${kind}-model`]]))
})

test.each([
  ["every kind", using(ALL), "serve", [8090, 8091, 8092, 18000, 18001]],
  ["only the kinds in use, for another root's aren't this one's", using(["llm"]), "serve", [18000]],
  ["an active model that isn't selected", { ...using([]), active: { tts: "voice" } }, "", [8092]],
  ["flags in either form", using(ALL), "serve --image-port=9001 --tts-port 9002", [8091, 9001, 9002, 18000, 18001]],
  ["a block of ports", using(ALL), "serve --runtime-port-base 30000", [30000, 30001, 30002, 30003, 30004]],
  [
    "a flag before a block",
    using(ALL),
    "--root /r serve --llm-port 9010 --runtime-port-base=30000",
    [9010, 30001, 30002, 30003, 30004]
  ]
])("the ports a gateway's backends use: %s", (_, config, args, want) => {
  expect([...backendPorts(config, args.split(" "))].sort((a, b) => a - b)).toEqual(want)
})

describe("restarting a managed gateway", () => {
  const READY_WAIT = 300
  /** Runs one step on a new root whose installed binary is this script: how it ended, and what it told the person. */
  const stepped = async (step: "start" | "smoke", script: string, prepare = async (_: Cli) => {}) => {
    const cli = await box.root()
    await prepare(cli)
    const st = await run(Store.open(cli.db))
    undo.add(() => run(Effect.ignore(st.close)))
    const r = new root.Root(cli.dir)
    const binary = box.path("local-base")
    writeFileSync(binary, `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    const target = {
      ...{ root: r, store: st, audit: audit.make(r) },
      ...{ config: await run(st.loadConfig()), catalog: await run(loadRoot(cli.dir)) }
    }
    const lines: Array<string> = []
    const ops = await run(managedOps(target, binary, [], (line) => lines.push(line)))
    const began = Date.now()
    const said = await failureOf((ops[step] ?? Effect.void).pipe(Effect.provideService(ReadyWait, READY_WAIT)))
    return { said, waited: Date.now() - began >= READY_WAIT, lines }
  }
  const restarted = (script: string) => stepped("start", script)

  test("fails when nothing answers, once the wait is over", async () => {
    const { said, waited } = await restarted("exit 0")
    expect([said.includes("did not become ready"), waited]).toEqual([true, true])
  })

  test("fails at once when the restart itself does", async () => {
    const { said, waited } = await restarted("echo broken >&2; echo again >&2; exit 1")
    expect([said.includes("broken; again"), waited]).toEqual([true, false])
  })

  test("skips smoke without the default chat model, and says so", async () => {
    const { said, lines } = await stepped("smoke", "exit 1")
    expect([said, lines]).toEqual(["succeeded", [expect.stringContaining("Smoke was skipped")]])
  })

  test("runs smoke with it installed, and fails as smoke does", async () => {
    const { said } = await stepped("smoke", "echo no answer; exit 1", async (cli) => {
      await tinyChat(cli.dir, "tiny-chat")
      await selectChat(cli, "tiny-chat")
    })
    expect(said).toContain("smoke: exit status 1: no answer")
  })
})

describe("asking a gateway if it's busy", () => {
  const answer = (busy: boolean) => new Response(JSON.stringify({ host: { activity: { busy } } }))

  /** Waits on a gateway, with a store of its own: what was warned of, and the keys left in the store. */
  const waited = async (gateway: (key: string, st: Store.Store) => Response | Promise<Response>) => {
    const dir = await configuredRoot(box.path())
    const st = await run(Store.open(join(dir, "local-base.db")))
    undo.add(() => run(Effect.ignore(st.close)))
    const base = serveWith((req) => gateway(req.headers.get("authorization") ?? "", st))
    const warnings: Array<string> = []
    const target = { store: st, audit: audit.make(new root.Root(dir)) }
    await run(waitGatewayIdle(target, base, 60_000, (line) => warnings.push(line), Effect.void))
    return { warnings, keysLeft: () => run(st.listAPIKeys()) }
  }

  test("uses one temporary key for the whole wait, and none is left", async () => {
    const keys: Array<string> = []
    const { warnings, keysLeft } = await waited((key) => answer(keys.push(key) <= 3))
    expect([keys.length, new Set(keys).size, warnings, await keysLeft()]).toEqual([4, 1, [], []])
  })

  test("names a key it couldn't delete, so that someone can", async () => {
    const { warnings } = await waited(async (_, st) => {
      await run(Effect.ignore(st.close))
      return answer(false)
    })
    expect(warnings).toEqual([expect.stringMatching(/temporary key .*local-base keys revoke /)])
  })

  test("follows no redirect with the key", async () => {
    const elsewhere: Array<string> = []
    const other = serveWith((req) => {
      elsewhere.push(req.url)
      return answer(false)
    })
    const gateway = serveWith(
      (req) => new Response(null, { status: 307, headers: { location: req.url.replace(/^http:..[^/]+/, other) } })
    )
    expect(await failureOf(gatewayActivity(gateway, "the-key"))).toContain("HTTP 307")
    expect(elsewhere).toEqual([])
  })

  test("needs proof that it's this root's: another that answers at the recorded address gets no key", async () => {
    const dir = await configuredRoot(box.path())
    const keys: Array<string> = []
    const impostor = serveWith((req) => {
      const key = req.headers.get("authorization")
      if (key !== null) keys.push(key)
      return Response.json({ instanceId: "someone-else", rootHash: "not-this-root", busy: false })
    })
    writeOwner(dir, Number(new URL(impostor).port), {
      instanceId: "the-real-one",
      rootHash: "this-root",
      serviceId: "com.localbase.gateway.test"
    })
    const CANNOT_TELL = "Cannot tell whether a gateway is running on this root"
    const { facts } = await run(Effect.scoped(gatewayFacts(new root.Root(dir), "/nowhere/local-base")))
    expect(facts.ownerManaged ?? false).toBe(false)
    expect(String(classifyGateway(facts))).toContain(CANNOT_TELL)
    expect(await failureOf(provenGatewayURL(new root.Root(dir)))).toContain(CANNOT_TELL)
    expect(keys).toEqual([])
  })

  test("needs one to be there", async () => {
    const dir = await configuredRoot(box.path())
    expect(await failureOf(provenGatewayURL(new root.Root(dir)))).not.toBe("succeeded")
  })
})
