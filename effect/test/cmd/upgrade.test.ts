// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase: upgrade_test.go (TestBackendPorts, TestManagedStartWaitsForReadiness),
// upgrade_ports_test.go, upgrade_activity_test.go, upgrade_owner_test.go, test_seams_test.go's
// TestReadyWaitLimit and key_sites_test.go's TestUpgradeAsksHowBusyOnlyOfTheGateway.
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
  readyWaitLimit,
  waitGatewayIdle
} from "../../src/cmd/upgrade.ts"
import * as root from "../../src/root/root.ts"
import { backendPorts } from "../../src/runtime/ports.ts"
import { emptyConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { classifyGateway } from "../../src/upgrade/decide.ts"
import { configuredRoot, run, sandbox } from "./harness.ts"

const box = sandbox()

const discard = { write: () => {} }

/** A Ctx whose output goes to text. */
const capture = () => {
  const out = { text: "" }
  const w = { write: (s: string) => void (out.text += s) }
  return { c: new Ctx({ root: "", json: false, nonInteractive: true }, w, w), out }
}

/** A server on a free loopback port. */
const serve = (handler: (req: Request) => Response | Promise<Response>) => {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler })
  return { port: s.port ?? 0, url: `http://127.0.0.1:${s.port}`, stop: () => void s.stop(true) }
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

describe("test_seams_test.go", () => {
  test("TestReadyWaitLimit", async () => {
    expect(await Effect.runPromise(readyWaitLimit)).toBe(90_000)
    expect(await Effect.runPromise(readyWaitLimit.pipe(Effect.provideService(ReadyWait, 1000)))).toBe(1000)
  })
})

describe("upgrade_test.go", () => {
  test("TestBackendPorts", () => {
    const uses = (...kinds: Array<string>) => Object.fromEntries(kinds.map((k) => [k, ["some-" + k + "-model"]]))
    let has = new Set(
      backendPorts(
        { ...emptyConfig(), port: 18000, sttPort: 18080, selected: uses("llm", "stt", "tts", "image", "video") },
        ["--root", "/r", "serve", "--tts-port", "28003", "--image-port", "28004"]
      )
    )
    for (const want of [18000, 18080, 28003, 28004, 8091])
      expect({ want, has: has.has(want) }).toEqual({ want, has: true })
    expect(has.has(8092) || has.has(8090)).toBe(false)

    // A root with no media model never started a media backend, so another root's on that port must not
    // read as a survivor of this one.
    has = new Set(
      backendPorts({ ...emptyConfig(), port: 29501, sttPort: 29502, selected: uses("llm") }, ["--root", "/r", "serve"])
    )
    expect([...has]).toEqual([29501])

    // Active without selected still counts.
    has = new Set(backendPorts({ ...emptyConfig(), port: 18000, active: { tts: "voice" } }, []))
    expect([...has]).toEqual([8092])
  })

  // A real service manager returns from restart before the gateway listens.
  test("TestManagedStartWaitsForReadiness", async () => {
    const dir = box.path()
    const r = await run(root.init(dir))
    const script = (body: string) => {
      const p = box.path("local-base")
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, "#!/bin/sh\n" + body + "\n", { mode: 0o755 })
      return p
    }
    const c = new Ctx({ root: dir, json: false, nonInteractive: true }, discard, discard)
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

describe("upgrade_ports_test.go", () => {
  // upgrade's survivor check looks for backends where serve put them: --x-port in either form, and
  // --runtime-port-base's block, as serve resolves them.
  test("TestUpgradeChecksTheBackendPortsServeUses", () => {
    const all = { llm: "m", stt: "m", tts: "m", image: "m", video: "m" }
    const cfg = { ...emptyConfig(), port: 18000, sttPort: 18001, active: all }
    for (const [args, want] of [
      [["serve"], [8090, 8091, 8092, 18000, 18001]],
      [
        ["serve", "--image-port=9001", "--tts-port", "9002"],
        [8091, 9001, 9002, 18000, 18001]
      ],
      [
        ["serve", "--runtime-port-base", "30000"],
        [30000, 30001, 30002, 30003, 30004]
      ],
      [
        ["serve", "--runtime-port-base=30000", "--video-port=9005"],
        [9005, 30000, 30001, 30002, 30003]
      ],
      [
        ["serve", "--llm-port", "9010", "--runtime-port-base", "30000"],
        [9010, 30001, 30002, 30003, 30004]
      ]
    ] as const) {
      expect({ args, got: [...backendPorts(cfg, args)].sort((a, b) => a - b) }).toEqual({ args, got: [...want] })
    }
  })
})

/** A scratch root's env with a store of its own, as Go's activityEnv. */
const activityEnv = async (st: Store.Store): Promise<Env> => {
  const dir = await configuredRoot(box.path())
  return run(Effect.scoped(Effect.map(openEnv(dir), (e) => ({ ...e, store: st }))))
}

const freshStore = async (): Promise<Store.Store> => {
  const p = box.path("db")
  mkdirSync(p, { recursive: true })
  return run(Store.open(join(p, "local-base.db")))
}

describe("upgrade_activity_test.go", () => {
  test("TestActivityKeyIsGoneAfterAsking", async () => {
    const st = await freshStore()
    const srv = serve(() => new Response(`{"host":{"activity":{"busy":false}}}`))
    try {
      const { c, out } = capture()
      await run(waitGatewayIdle(c, await activityEnv(st), srv.url, 0, Effect.void))
      expect(await run(st.listAPIKeys())).toEqual([])
      expect(out.text).toBe("")
    } finally {
      srv.stop()
      await run(Effect.ignore(st.close))
    }
  }, 30_000)

  // A working key left behind is worth a line, and the line has to say which key, or nobody can revoke it.
  test("TestActivityKeyThatCannotBeDeletedIsReported", async () => {
    const st = await freshStore()
    const srv = serve(async () => {
      await run(Effect.ignore(st.close)) // so the delete after this request fails
      return new Response(`{"host":{"activity":{"busy":false}}}`)
    })
    try {
      const { c, out } = capture()
      await run(waitGatewayIdle(c, await activityEnv(st), srv.url, 0, Effect.void))
      expect(out.text).toContain("temporary key")
      expect(out.text).toContain("local-base keys revoke ")
    } finally {
      srv.stop()
    }
  }, 30_000)

  // A --wait that polls many times asks with one temporary key for the whole wait.
  test("TestWaitingForAnIdleGatewayUsesOneKey", async () => {
    const st = await freshStore()
    let polls = 0
    const keys = new Set<string>()
    const srv = serve((req) => {
      polls++
      keys.add(req.headers.get("authorization") ?? "")
      return new Response(`{"host":{"activity":{"busy":${polls <= 3}}}}`)
    })
    try {
      await run(waitGatewayIdle(capture().c, await activityEnv(st), srv.url, 60_000, Effect.void))
      expect({ polls, keys: keys.size }).toEqual({ polls: 4, keys: 1 })
      expect(await run(st.listAPIKeys())).toEqual([])
    } finally {
      srv.stop()
      await run(Effect.ignore(st.close))
    }
  }, 30_000)
})

const CANNOT_TELL = "Cannot tell whether a gateway is running on this root"

describe("upgrade_owner_test.go", () => {
  // upgrade asks a gateway how busy it is with a temporary key only once the gateway has proven it is this
  // root's. A live PID and a listener at the recorded address that answers for another root get no key,
  // and the upgrade refuses, changing nothing.
  test("TestUpgradeSendsItsKeyOnlyToAProvenGateway", async () => {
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
      const lock = join(dir, "runtime", "gateway.lock")
      mkdirSync(lock, { recursive: true, mode: 0o700 })
      writeFileSync(
        join(lock, "owner.json"),
        JSON.stringify({
          version: 2,
          instanceId: "the-real-one",
          root: dir,
          rootHash: "this-root",
          pid: process.pid,
          startedAt: "2026-11-10T00:00:00Z",
          host: "127.0.0.1",
          port: impostor.port,
          instanceToken: "the-token",
          serviceId: "com.localbase.gateway.test"
        }),
        { mode: 0o600 }
      )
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
              yield* Effect.ignore(waitGatewayIdle(capture().c, e, base.success, 50, Effect.void))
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
  test("TestUpgradeWaitsForNoGatewayThatIsNotThere", async () => {
    const dir = await configuredRoot(box.path())
    const base = await run(Effect.scoped(Effect.flatMap(readEnv(dir, true), (e) => Effect.result(idleWaitBase(e)))))
    expect(Result.isFailure(base)).toBe(true)
  }, 30_000)
})

describe("key_sites_test.go (upgrade)", () => {
  // The activity question goes to the gateway alone: a redirect is an error, and nothing follows it.
  test("TestUpgradeAsksHowBusyOnlyOfTheGateway", async () => {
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
