// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Shared by the hub tests: directories, effects run with a test environment, the recorded Hub. */
import { afterAll, afterEach } from "bun:test"
import { ConfigProvider, Effect, Logger, References } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PUBLIC_ENDPOINT } from "../../src/hub/classify.ts"
import { REPO } from "../fixture.ts"

export const HUB_TESTDATA = join(REPO, "internal/hub/testdata")

const dirs: Array<string> = []
const servers: Array<{ stop: (force?: boolean) => unknown }> = []

afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true)
})

afterAll(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

// No test may reach a proxy, or the real Hugging Face.
for (const n of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HF_ENDPOINT"])
  delete process.env[n]

/** A fresh directory, as t.TempDir gives. */
export const tempDir = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-hub-")))
  dirs.push(d)
  return d
}

/** A logged line: level, message and annotations. */
export interface Logged {
  readonly level: string
  readonly message: unknown
  readonly annotations: Record<string, unknown>
}

/** Runs an effect with this environment and collects what it logs. */
export const run = async <A, E>(
  e: Effect.Effect<A, E>,
  env: Record<string, string> = {}
): Promise<{ readonly value: A; readonly logs: Array<Logged> }> => {
  const logs: Array<Logged> = []
  const logger = Logger.make(({ message, fiber, logLevel }) => {
    logs.push({ level: logLevel, message, annotations: { ...fiber.getRef(References.CurrentLogAnnotations) } })
  })
  const value = await Effect.runPromise(
    e.pipe(
      Effect.provide(Logger.layer([logger])),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))
    )
  )
  return { value, logs }
}

/** The value of an effect run with {@link run}. */
export const value = async <A, E>(e: Effect.Effect<A, E>, env: Record<string, string> = {}): Promise<A> =>
  (await run(e, env)).value

/** The outcome as Go's tests see it: the value, or the error. */
export const outcome = async <A, E>(e: Effect.Effect<A, E>): Promise<{ readonly ok: A } | { readonly error: E }> => {
  const r = await value(Effect.result(e))
  return r._tag === "Success" ? { ok: r.success } : { error: r.failure }
}

/** A local server on a free loopback port, stopped after the test. */
export const serve = (fetch: (req: Request) => Response | Promise<Response>): string => {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch })
  servers.push(s)
  return `http://127.0.0.1:${s.port}`
}

/** The path and query of a request as sent (Go's RequestURI). */
export const requestUri = (req: Request): string => req.url.replace(/^[a-z]+:\/\/[^/]+/, "")

/**
 * The recorded Hub responses (testdata/hub, keyed by the public URL, as tools/golden/hub.ts records
 * them). misses counts requests with no fixture.
 */
export const fixtureHub = (): { readonly url: string; readonly misses: () => number } => {
  let misses = 0
  const url = serve((req) => {
    const pub = PUBLIC_ENDPOINT + requestUri(req)
    const name = createHash("sha256").update(pub).digest("hex").slice(0, 24) + ".json"
    let f: { url: string; status: number; body: string }
    try {
      f = JSON.parse(fs.readFileSync(join(HUB_TESTDATA, "hub", name), "utf8")) as typeof f
    } catch {
      misses++
      console.log(`no fixture for ${pub}`)
      return new Response("404 page not found\n", { status: 404 })
    }
    return new Response(f.body, { status: f.status })
  })
  return { url, misses: () => misses }
}

/** A value as JSON sees it: what Go's tests compare. */
export const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v) ?? "null")
