// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Ctx } from "../../src/cli/cli.ts"
import { type Env, openEnv } from "../../src/cmd/env.ts"
import { readEnv } from "../../src/cmd/readenv.ts"
import {
  gatewayActivity,
  gatherGatewayFacts,
  idleWaitBase,
  managedOps,
  ReadyWait,
  waitGatewayIdle
} from "../../src/cmd/upgrade.ts"
import * as root from "../../src/root/root.ts"
import { backendPorts } from "../../src/runtime/ports.ts"
import { emptyConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { classifyGateway } from "../../src/upgrade/decide.ts"
import { configuredRoot, run, sandbox, capture, serve, writeOwner } from "./harness.ts"

const box = sandbox()

/** A Ctx whose output goes to text. */
const captureCtx = () => {
  const out = capture()
  return { c: new Ctx({ root: "", json: false, nonInteractive: true }, out, out), out }
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

describe("upgrade", () => {
  const uses = (...kinds: Array<string>) => Object.fromEntries(kinds.map((k) => [k, ["some-" + k + "-model"]]))
  const every = { llm: "m", stt: "m", tts: "m", image: "m", video: "m" }
  const active = { ...emptyConfig(), port: 18000, sttPort: 18001, active: every }
  test.each([
    [
      "selected kinds and serve's flags",
      { ...emptyConfig(), port: 18000, sttPort: 18080, selected: uses("llm", "stt", "tts", "image", "video") },
      ["--root", "/r", "serve", "--tts-port", "28003", "--image-port", "28004"],
      [8091, 18000, 18080, 28003, 28004]
    ],
    // Another root's media backend must not read as a survivor of this one.
    [
      "no media model, no media ports",
      { ...emptyConfig(), port: 29501, sttPort: 29502, selected: uses("llm") },
      ["serve"],
      [29501]
    ],
    ["active without selected", { ...emptyConfig(), port: 18000, active: { tts: "voice" } }, [], [8092]],
    ["the defaults", active, ["serve"], [8090, 8091, 8092, 18000, 18001]],
    [
      "--x-port in either form",
      active,
      ["serve", "--image-port=9001", "--tts-port", "9002"],
      [8091, 9001, 9002, 18000, 18001]
    ],
    ["a port block", active, ["serve", "--runtime-port-base", "30000"], [30000, 30001, 30002, 30003, 30004]],
    [
      "a block and a flag",
      active,
      ["serve", "--runtime-port-base=30000", "--video-port=9005"],
      [9005, 30000, 30001, 30002, 30003]
    ],
    [
      "a flag before the block",
      active,
      ["serve", "--llm-port", "9010", "--runtime-port-base", "30000"],
      [9010, 30001, 30002, 30003, 30004]
    ]
  ])("upgrade checks the backend ports serve uses: %s", (_name, cfg, args, want) => {
    const got = [...backendPorts(cfg, args)].sort((a, b) => a - b)
    expect(got).toEqual(want)
  })

  // A real service manager returns from restart before the gateway listens.
  test("managed start waits for readiness", async () => {
    const dir = box.path()
    const r = await run(root.init(dir))
    const script = (body: string) => {
      const p = box.path("local-base")
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, "#!/bin/sh\n" + body + "\n", { mode: 0o755 })
      return p
    }
    const c = new Ctx({ root: dir, json: false, nonInteractive: true }, capture(), capture())
    const e: Env = await run(
      Effect.scoped(Effect.map(readEnv(dir, false), (x) => ({ ...x, root: r, config: emptyConfig() })))
    )
    const wait = 300
    const start = async (binary: string) => {
      const t = Date.now()
      const res = await run(
        Effect.result(
          Effect.flatMap(managedOps(c, e, binary, []), (ops) => ops.start ?? Effect.void).pipe(
            Effect.provideService(ReadyWait, wait)
          )
        )
      )
      return { err: Result.isFailure(res) ? errText(res.failure) : "", took: Date.now() - t }
    }

    // The manager accepted it, and nothing ever answers: that is a failed start, so it rolls back.
    let got = await start(script("exit 0"))
    expect(got.err).toContain("did not become ready")
    expect(got.took).toBeGreaterThanOrEqual(wait)

    // A restart that fails says so at once, and nothing waits for it.
    got = await start(script("echo broken >&2; exit 1"))
    expect(got.err).toContain("broken")
    expect(got.err).not.toContain("did not become ready")
    expect(got.took).toBeLessThan(wait)
  }, 30_000)
})

/** A scratch root's env with a store of its own. */
const activityEnv = async (st: Store.Store): Promise<Env> => {
  const dir = await configuredRoot(box.path())
  return run(Effect.scoped(Effect.map(openEnv(dir), (e) => ({ ...e, store: st }))))
}

const freshStore = async (): Promise<Store.Store> => {
  const p = box.path("db")
  mkdirSync(p, { recursive: true })
  return run(Store.open(join(p, "local-base.db")))
}

describe("upgrade activity", () => {
  test("activity key is gone after asking", async () => {
    const st = await freshStore()
    const srv = serve(() => new Response(`{"host":{"activity":{"busy":false}}}`))
    try {
      const { c, out } = captureCtx()
      await run(waitGatewayIdle(c, await activityEnv(st), srv.url, 0, Effect.void))
      expect(await run(st.listAPIKeys())).toEqual([])
      expect(out.text).toBe("")
    } finally {
      srv.stop()
      await run(Effect.ignore(st.close))
    }
  }, 30_000)

  // A working key left behind is worth a line, and the line has to say which key, or nobody can revoke it.
  test("activity key that cannot be deleted is reported", async () => {
    const st = await freshStore()
    const srv = serve(async () => {
      await run(Effect.ignore(st.close)) // so the delete after this request fails
      return new Response(`{"host":{"activity":{"busy":false}}}`)
    })
    try {
      const { c, out } = captureCtx()
      await run(waitGatewayIdle(c, await activityEnv(st), srv.url, 0, Effect.void))
      expect(out.text).toContain("temporary key")
      expect(out.text).toContain("local-base keys revoke ")
    } finally {
      srv.stop()
    }
  }, 30_000)

  // A --wait that polls many times asks with one temporary key for the whole wait.
  test("waiting for an idle gateway uses one key", async () => {
    const st = await freshStore()
    let polls = 0
    const keys = new Set<string>()
    const srv = serve((req) => {
      polls++
      keys.add(req.headers.get("authorization") ?? "")
      return new Response(`{"host":{"activity":{"busy":${polls <= 3}}}}`)
    })
    try {
      await run(waitGatewayIdle(captureCtx().c, await activityEnv(st), srv.url, 60_000, Effect.void))
      expect({ polls, keys: keys.size }).toEqual({ polls: 4, keys: 1 })
      expect(await run(st.listAPIKeys())).toEqual([])
    } finally {
      srv.stop()
      await run(Effect.ignore(st.close))
    }
  }, 30_000)
})

const CANNOT_TELL = "Cannot tell whether a gateway is running on this root"

describe("upgrade owner", () => {
  // upgrade asks a gateway how busy it is with a temporary key only once the gateway has proven it is this
  // root's. A live PID and a listener at the recorded address that answers for another root get no key,
  // and the upgrade refuses, changing nothing.
  test("upgrade sends its key only to a proven gateway", async () => {
    const dir = await configuredRoot(box.path())
    const asked: Array<string> = []
    const impostor = serve((req) => {
      const u = new URL(req.url)
      if (u.pathname === "/_localbase/instance" && req.method === "GET") {
        return Response.json({ instanceId: "someone-else", rootHash: "not-this-root" })
      }
      const a = req.headers.get("authorization")
      if (a !== null && a !== "") asked.push(`${req.method} ${u.pathname} ${a}`)
      return new Response(`{"busy":false}`)
    })
    try {
      writeOwner(dir, impostor.port, {
        instanceId: "the-real-one",
        rootHash: "this-root",
        serviceId: "com.localbase.gateway.test"
      })
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const e = yield* readEnv(dir, true)
            const { facts } = yield* gatherGatewayFacts(e, "/nowhere/local-base")
            expect(facts.lockState).not.toBe("active")
            expect(facts.ownerManaged === true).toBe(false)
            const classified = classifyGateway(facts)
            expect(errText(classified)).toContain(CANNOT_TELL)
            // The wait, as the install runs it: a base only from a proven gateway, then the key.
            const base = yield* Effect.result(idleWaitBase(e))
            if (Result.isSuccess(base))
              yield* Effect.ignore(waitGatewayIdle(captureCtx().c, e, base.success, 50, Effect.void))
            expect(Result.isFailure(base) ? errText(base.failure) : "").toContain(CANNOT_TELL)
          })
        )
      )
      expect(asked).toEqual([])
    } finally {
      impostor.stop()
    }
  }, 30_000)

  // With no owner record at all, the wait is refused rather than reading a missing owner.
  test("upgrade waits for no gateway that is not there", async () => {
    const dir = await configuredRoot(box.path())
    const base = await run(Effect.scoped(Effect.flatMap(readEnv(dir, true), (e) => Effect.result(idleWaitBase(e)))))
    expect(Result.isFailure(base)).toBe(true)
  }, 30_000)
})

describe("key sites (upgrade)", () => {
  // The activity question goes to the gateway alone: a redirect is an error, and nothing follows it.
  test("upgrade asks how busy only of the gateway", async () => {
    const elsewhere: Array<string> = []
    const other = serve((req) => {
      elsewhere.push(`${req.method} ${new URL(req.url).pathname} ${req.headers.get("authorization") ?? ""}`)
      return new Response(`{"host":{"activity":{"busy":false}}}`)
    })
    const gw = serve((req) => {
      const u = new URL(req.url)
      return new Response(null, { status: 307, headers: { location: other.url + u.pathname + u.search } })
    })
    try {
      const got = await run(Effect.result(gatewayActivity(gw.url, "the-key")))
      expect(Result.isFailure(got) ? errText(got.failure) : "succeeded").toContain("HTTP 307")
      expect(elsewhere).toEqual([])
    } finally {
      gw.stop()
      other.stop()
    }
  })
})
