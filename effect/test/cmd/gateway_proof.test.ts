// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase: owner_proof_test.go, instance_reads_test.go, instance_writes_test.go and
// key_sites_test.go (this unit's commands: the placement and upgrade parts are those units'), and
// dash_args_test.go's walk of the real command tree.
import { BunServices } from "@effect/platform-bun"
import { describe, expect, test } from "bun:test"
import { ConfigProvider, Effect } from "effect"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Ctx, type Command } from "../../src/cli/cli.ts"
import { errorText } from "../../src/cli/printable.ts"
import { app } from "../../src/cmd/app.ts"
import type { Env } from "../../src/cmd/env.ts"
import { readEnv } from "../../src/cmd/readenv.ts"
import { gatewayDefaultModel, reportLogOutages } from "../../src/cmd/service.ts"
import { writeThroughGateway } from "../../src/cmd/usage.ts"
import { configuredRoot, run, runApp, sandbox } from "./harness.ts"

const box = sandbox()

const discard = { write: () => {} }

/** writeOwner: a gateway owner for the root, alive (this process) at host:port. */
const writeOwner = (rootDir: string, host: string, port: number, instanceId: string, rootHash: string) => {
  const lock = join(rootDir, "runtime", "gateway.lock")
  mkdirSync(lock, { recursive: true, mode: 0o700 })
  writeFileSync(
    join(lock, "owner.json"),
    JSON.stringify({
      version: 2,
      instanceId,
      root: rootDir,
      rootHash,
      pid: process.pid,
      startedAt: "2026-11-06T00:00:00Z",
      host,
      port,
      instanceToken: "the-token"
    }),
    { mode: 0o600 }
  )
}

/** A server on a free loopback port, recording what reached it beyond the identity check. */
const serve = (handler: (req: Request) => Response | Promise<Response>) => {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler })
  return { port: s.port ?? 0, url: `http://127.0.0.1:${s.port}`, stop: () => void s.stop(true) }
}

/** readEnv for dir, run with f; the env's store is closed after. */
const withEnv = <A>(dir: string, f: (e: Env) => Effect.Effect<A, unknown>) =>
  run(Effect.scoped(Effect.flatMap(readEnv(dir, true), f)))

describe("owner_proof_test.go", () => {
  // A live PID in owner.json isn't proof that the gateway it names is answering at that address. The
  // CLI asks for proof (instance id and root hash) before it sends the instance token on any other
  // route or writes through it. Here an impostor answers with someone else's identity.
  test("TestTheCLITrustsOnlyAProvenGateway", async () => {
    const dir = await configuredRoot(box.path())
    const asked: Array<string> = []
    const impostor = serve((req) => {
      const u = new URL(req.url)
      if (u.pathname === "/_localbase/instance" && req.method === "GET") {
        return Response.json({ instanceId: "someone-else", rootHash: "not-this-root" })
      }
      asked.push(`${req.method} ${u.pathname} token=${req.headers.get("x-localbase-instance-token") ?? ""}`)
      return Response.json({ modelId: "x", defaults: ["x"] })
    })
    try {
      writeOwner(dir, "127.0.0.1", impostor.port, "the-real-one", "this-root")
      let wrote = false
      await withEnv(dir, (e) =>
        Effect.gen(function* () {
          expect(yield* gatewayDefaultModel(e)).toBeUndefined()
          expect(
            yield* reportLogOutages(new Ctx({ root: dir, json: false, nonInteractive: true }, discard, discard), e)
          ).toEqual([])
          const w = yield* Effect.result(
            writeThroughGateway(
              e,
              "/_localbase/usage",
              { action: "clear" },
              Effect.sync(() => {
                wrote = true
                return {}
              })
            )
          )
          expect(w._tag).toBe("Failure")
        })
      )
      expect(wrote).toBe(false)
      const r = await runApp(["--root", dir, "models", "cancel", "qwen3.5-4b-q4_k_m"])
      expect(r.code).not.toBe(0)
      expect(r.out).toContain("Cannot tell whether a gateway is running on this root")
      expect(asked).toEqual([])
    } finally {
      impostor.stop()
    }
  })

  // An owner record whose host isn't one: the requests fail as errors, not crashes. (The model id's
  // escaping is checked through gatewayPlacement, the placement unit's.)
  test("TestRequestsToTheGatewayAreBuiltSafely", async () => {
    const dir = await configuredRoot(box.path())
    writeOwner(dir, "127.0.0.1\x7f", 1, "id", "hash") // not a host
    await withEnv(dir, (e) =>
      Effect.gen(function* () {
        expect(yield* gatewayDefaultModel(e)).toBeUndefined()
        expect(
          yield* reportLogOutages(new Ctx({ root: dir, json: false, nonInteractive: true }, discard, discard), e)
        ).toEqual([])
      })
    )
  })
})

const ctx = (dir: string, out: { write: (s: string) => void } = discard) =>
  new Ctx({ root: dir, json: false, nonInteractive: true }, out, out)

describe("instance_reads_test.go", () => {
  // A proven gateway is asked on each read site's own route, with the instance token, and what it
  // answers is what the site returns.
  test("TestTheReadSitesAskTheProvenGateway", async () => {
    const dir = await configuredRoot(box.path())
    const asked: Array<string> = []
    const gw = serve((req) => {
      const u = new URL(req.url)
      asked.push(`${u.pathname}?${u.search.slice(1)} token=${req.headers.get("x-localbase-instance-token") ?? ""}`)
      if (u.pathname === "/_localbase/instance") {
        return Response.json({
          instanceId: "id",
          rootHash: "hash",
          logOutages: [{ log: "requests", reason: "the disk is full" }]
        })
      }
      if (u.pathname === "/_localbase/default-model") {
        return Response.json({ modelId: "the-default", defaults: ["the-default"] })
      }
      return new Response(null, { status: 404 })
    })
    try {
      writeOwner(dir, "127.0.0.1", gw.port, "id", "hash")
      await withEnv(dir, (e) =>
        Effect.gen(function* () {
          expect((yield* gatewayDefaultModel(e))?.modelId).toBe("the-default")
          const outages = yield* reportLogOutages(ctx(dir), e)
          expect(outages.map((o) => o.log)).toEqual(["requests"])
        })
      )
      for (const w of ["/_localbase/default-model?", "/_localbase/instance?"])
        expect(asked).toContain(`${w} token=the-token`)
      for (const a of asked) expect(a).toEndWith(" token=the-token")
    } finally {
      gw.stop()
    }
  })

  // The read sites follow no redirect. The proven gateway answers its identity check, then sends each
  // read elsewhere, to a server that answers as the gateway would. reportLogOutages reads the identity
  // route itself, so once it runs, the second call there is the one sent elsewhere.
  test("TestTheReadSitesFollowNoRedirect", async () => {
    const dir = await configuredRoot(box.path())
    const elsewhere: Array<string> = []
    const other = serve((req) => {
      const u = new URL(req.url)
      elsewhere.push(`${u.pathname} token=${req.headers.get("x-localbase-instance-token") ?? ""}`)
      if (u.pathname === "/_localbase/instance") {
        return Response.json({
          instanceId: "id",
          rootHash: "hash",
          logOutages: [{ log: "requests", reason: "elsewhere" }]
        })
      }
      return Response.json({ modelId: "elsewhere", defaults: ["elsewhere"] })
    })
    let logsRead = false
    let instanceCalls = 0
    const gw = serve((req) => {
      const u = new URL(req.url)
      if (u.pathname === "/_localbase/instance") {
        if (logsRead) instanceCalls++
        if (!logsRead || instanceCalls === 1) return Response.json({ instanceId: "id", rootHash: "hash" })
      }
      return Response.redirect(other.url + u.pathname + u.search, 307)
    })
    try {
      writeOwner(dir, "127.0.0.1", gw.port, "id", "hash")
      await withEnv(dir, (e) =>
        Effect.gen(function* () {
          expect(yield* gatewayDefaultModel(e)).toBeUndefined()
          logsRead = true
          expect(yield* reportLogOutages(ctx(dir), e)).toEqual([])
        })
      )
      expect(elsewhere).toEqual([])
    } finally {
      gw.stop()
      other.stop()
    }
  })
})

describe("instance_writes_test.go", () => {
  /** sent: the method, route, token, type and JSON body of each write a fake gateway got. */
  const describeWrite = async (req: Request) =>
    `${req.method} ${new URL(req.url).pathname} token=${req.headers.get("x-localbase-instance-token") ?? ""} type=${req.headers.get("content-type") ?? ""} ${(await req.text()).trim()}`

  /** writeSitesEnv: a configured root whose owner names a gateway served by handler, proven first. */
  const writeSitesRoot = async (handler: (req: Request) => Response | Promise<Response>) => {
    const dir = await configuredRoot(box.path())
    const gw = serve((req) => {
      if (new URL(req.url).pathname === "/_localbase/instance" && req.method === "GET") {
        return Response.json({ instanceId: "id", rootHash: "hash" })
      }
      return handler(req)
    })
    writeOwner(dir, "127.0.0.1", gw.port, "id", "hash")
    return { dir, stop: gw.stop }
  }

  // models cancel posts its cancel to the proven gateway, with the token, and answers with the
  // gateway's operation; a refusal the gateway explains is the gateway's own message.
  test("TestModelsCancelAsksTheProvenGateway", async () => {
    const got: Array<string> = []
    let refuse = false
    const { dir, stop } = await writeSitesRoot(async (req) => {
      got.push(await describeWrite(req))
      if (refuse) return Response.json({ error: { message: "Nothing is installing that model." } }, { status: 409 })
      return Response.json({ modelId: "m", state: "cancelled", detail: "Stopped." })
    })
    try {
      let r = await runApp(["--root", dir, "models", "cancel", "m"])
      expect(r.code).toBe(0)
      expect(r.out).toContain("Stopped.")
      refuse = true
      r = await runApp(["--root", dir, "models", "cancel", "m"])
      expect(r.code).not.toBe(0)
      expect(r.out).toContain("Nothing is installing that model.")
      const want = `POST /_localbase/model-management token=the-token type=application/json {"action":"cancel","modelId":"m"}`
      expect(got).toEqual([want, want])
    } finally {
      stop()
    }
  })

  // A write through the gateway posts the body to the proven gateway, with the token, and answers with
  // what the gateway did, marked as through the gateway.
  test("TestAWriteGoesThroughTheProvenGateway", async () => {
    const got: Array<string> = []
    const { dir, stop } = await writeSitesRoot(async (req) => {
      got.push(await describeWrite(req))
      return Response.json({ object: "usage.settings", recording: false })
    })
    try {
      let wrote = false
      const out = await withEnv(dir, (e) =>
        writeThroughGateway(
          e,
          "/_localbase/usage",
          { action: "pause" },
          Effect.sync(() => {
            wrote = true
            return {}
          })
        )
      )
      expect(wrote).toBe(false)
      expect(out["via"]).toBe("gateway")
      expect(out["recording"]).toBe(false)
      expect(out["object"]).toBeUndefined()
      expect(got).toEqual([`POST /_localbase/usage token=the-token type=application/json {"action":"pause"}`])
    } finally {
      stop()
    }
  })

  // Neither write follows a redirect. The proven gateway sends each write elsewhere, to a server that
  // accepts it as the gateway would: following it would hand that server the token and the change.
  test("TestTheWritesFollowNoRedirect", async () => {
    const elsewhere: Array<string> = []
    const other = serve(async (req) => {
      elsewhere.push(await describeWrite(req))
      return Response.json({ modelId: "m", state: "cancelled", recording: false })
    })
    const { dir, stop } = await writeSitesRoot((req) => {
      const u = new URL(req.url)
      return Response.redirect(other.url + u.pathname + u.search, 307)
    })
    try {
      const r = await runApp(["--root", dir, "models", "cancel", "m"])
      expect(r.code).not.toBe(0)
      expect(r.out).toContain("(HTTP 307)")
      const w = await withEnv(dir, (e) =>
        Effect.result(writeThroughGateway(e, "/_localbase/usage", { action: "pause" }, Effect.succeed({})))
      )
      expect(w._tag).toBe("Failure")
      if (w._tag === "Failure") expect(errorText(w.failure)).toContain("(HTTP 307)")
      expect(elsewhere).toEqual([])
    } finally {
      stop()
      other.stop()
    }
  })
})

describe("key_sites_test.go", () => {
  // smoke sends its temporary key, as Authorization and X-Api-Key, to the proven gateway alone. Here the
  // gateway proves itself and answers /health, then redirects the first keyed request to a server that
  // would answer it. No redirect is followed, so that server sees no request at all, and smoke reports
  // the 3xx as a failed step, not a pass.
  test("TestSmokeSendsItsKeyNowhereButTheGateway", async () => {
    const dir = await configuredRoot(box.path())
    const record = (req: Request) =>
      `${req.method} ${new URL(req.url).pathname} authorization=${req.headers.get("authorization") ?? ""} x-api-key=${req.headers.get("x-api-key") ?? ""}`
    const elsewhere: Array<string> = []
    const atGateway: Array<string> = []
    const other = serve((req) => {
      elsewhere.push(record(req))
      return Response.json({ data: [] })
    })
    const gw = serve((req) => {
      const u = new URL(req.url)
      if (u.pathname === "/_localbase/instance") return Response.json({ instanceId: "id", rootHash: "hash" })
      if (u.pathname === "/health") {
        return Response.json({ status: "ok", version: "x", modalities: { llm: { configured: true, state: "ready" } } })
      }
      atGateway.push(record(req))
      return Response.redirect(other.url + u.pathname + u.search, 307)
    })
    try {
      writeOwner(dir, "127.0.0.1", gw.port, "id", "hash")
      const r = await runApp(["--root", dir, "--json", "smoke", "--timeout", "5"])
      expect(r.out).toContain("Smoke check failed")
      expect(r.out).toContain("HTTP 307")
      expect(r.out).not.toContain("Smoke check passed")
      expect(atGateway.length).toBeGreaterThan(0)
      expect(atGateway[0]).toContain("authorization=Bearer ")
      expect(atGateway[0]).not.toEndWith("x-api-key=")
      expect(elsewhere).toEqual([])
    } finally {
      gw.stop()
      other.stop()
    }
  })
})

describe("dash_args_test.go", () => {
  // Every command that takes a positional, walked from the real tree so a new one is covered: after
  // `--`, a value that starts with '-' reaches it as that value.
  test("TestEveryPositionalTakesADashValueAfterTheSeparator", async () => {
    type Cmd = Command<BunServices.BunServices>
    const a = app({ stdout: discard, stderr: discard })
    let got: ReadonlyArray<string> = []
    const targets: Array<ReadonlyArray<string>> = []
    // The tree again, each runnable command with a positional answering with what it was given.
    const swap = (c: Cmd, path: ReadonlyArray<string>): Cmd => {
      const takes = (c.maxArgs ?? 0) >= 1 && c.run !== undefined
      if (takes) targets.push(path)
      const sub = c.sub?.map((s) => swap(s, [...path, s.name]))
      return {
        ...c,
        ...(takes ? { run: (x: Ctx) => Effect.sync(() => ((got = [...x.args]), {})) } : {}),
        ...(sub !== undefined ? { sub } : {})
      }
    }
    a.root = swap(a.root, [])
    const commands = new Map<string, Cmd>()
    const index = (c: Cmd, path: ReadonlyArray<string>) => {
      commands.set(path.join(" "), c)
      for (const s of c.sub ?? []) index(s, [...path, s.name])
    }
    index(a.root, [])
    for (const path of targets) {
      const c = commands.get(path.join(" "))
      const args = [...path, "--", "-AnZqiOlvvn8"]
      for (let i = 1; i < (c?.minArgs ?? 0); i++) args.push("second")
      got = []
      await Effect.runPromise(
        a
          .run(args)
          .pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv()),
            Effect.provide(BunServices.layer)
          )
      )
      expect({ path: path.join(" "), first: got[0] }).toEqual({ path: path.join(" "), first: "-AnZqiOlvvn8" })
    }
    // Go's floor, with every unit's commands.
    expect(targets.length).toBeGreaterThanOrEqual(15)
  })
})
