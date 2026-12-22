// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * serve's composition (internal/gatewayrun): the root refusal, the checks before the log opens, the
 * connection caps, the first-run link, the running overrides, the lab stop, and what Go's run.go
 * source tests check (the style sheet, the gateway's fields, the order of the stop, no backup).
 * Ported from run_test.go, connlimits_test.go, loginlink_test.go, running_overrides_test.go,
 * browser_stylesheet_test.go, serve_fields_test.go and reach_test.go; whole runs are in serve.test.ts
 * and test/gateway.test.ts.
 */
import { describe, expect, test } from "bun:test"
import { ConfigProvider, Effect, Exit, Layer } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { modelIdFromPath } from "../../src/gateway/audit.ts"
import { openFileLimit } from "../../src/gateway/filelimit.ts"
import { temporaryAcceptError } from "../../src/gateway/listener.ts"
import { pathUnescape } from "../../src/gateway/mux.ts"
import { startRefusalPath } from "../../src/obs/rootfiles.ts"
import {
  BadInput,
  connectionLimits,
  firstRunLinkAllowed,
  LAB_STOP_STUCK_ENV,
  labStopStuck,
  layer,
  ListenerFailed,
  preflight,
  ROOT_REFUSAL,
  rootRefusal,
  runningOverrides
} from "../../src/gatewayrun/run.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { releaseBuild } from "../../src/version/version.ts"
import { MAX_CONNECTIONS_KEY, MAX_CONNECTIONS_PER_IP_KEY } from "../../src/store/localSchema.ts"

const scratch = () => fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-serve-")))

describe("the root refusal", () => {
  // A gateway runs the backends it downloads and reads model files from anywhere, so as root all of
  // that runs as root. It stops before it opens the root, unless asked not to, and says how to go ahead.
  test("refuses root before opening it", async () => {
    const dir = join(scratch(), "root")
    const exit = await Effect.runPromiseExit(Effect.scoped(Layer.build(layer({ root: dir, effectiveUid: () => 0 }))))
    expect(Exit.isFailure(exit)).toBe(true)
    const err = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined
    const failure = err !== undefined && err._tag === "Fail" ? err.error : undefined
    expect(failure).toBeInstanceOf(BadInput)
    const message = failure instanceof BadInput ? failure.message : ""
    expect(message).toContain("Refusing to serve as root")
    expect(message).toContain("--allow-root")
    expect(fs.existsSync(dir)).toBe(false)
  })

  test("as root when asked to, or as an ordinary user", () => {
    expect(rootRefusal({ effectiveUid: () => 0 })?.message).toBe(ROOT_REFUSAL)
    expect(rootRefusal({ effectiveUid: () => 0, allowRoot: true })).toBeUndefined()
    expect(rootRefusal({ effectiveUid: () => 501 })).toBeUndefined()
  })
})

describe("before the log opens", () => {
  test("a planted link refuses the start, and the refusal is noted once", async () => {
    const root = scratch()
    const target = join(scratch(), "elsewhere.jsonl")
    fs.writeFileSync(target, "")
    fs.mkdirSync(join(root, "logs"), { mode: 0o700 })
    fs.symlinkSync(target, join(root, "logs", "events.jsonl"))
    const first = await Effect.runPromise(Effect.flip(preflight(root)))
    expect(first._tag).toBe("UnsafeFileError")
    expect(first.message).toContain("symbolic link")
    expect(fs.existsSync(startRefusalPath(root))).toBe(true)
    // Nothing was written through the link.
    expect(fs.readFileSync(target, "utf8")).toBe("")
  })

  test("a root that passes clears the note", async () => {
    const root = scratch()
    fs.mkdirSync(join(root, "runtime"), { mode: 0o700 })
    fs.writeFileSync(startRefusalPath(root), "{}", { mode: 0o600 })
    await Effect.runPromise(preflight(root))
    expect(fs.existsSync(startRefusalPath(root))).toBe(false)
  })
})

describe("connection caps", () => {
  const saved = (m: Record<string, string>) => (key: string) => Effect.succeed(m[key])

  test("a saved cap, else the default (TestSavedConnLimit)", async () => {
    const none = await Effect.runPromise(connectionLimits({}, saved({}), undefined))
    expect(none).toEqual({ global: 4096, perIp: 256 })
    for (const [value, want] of [
      ["100", 100],
      ["0", 0],
      ["-1", 4096],
      ["many", 4096]
    ] as const) {
      const got = await Effect.runPromise(connectionLimits({}, saved({ [MAX_CONNECTIONS_KEY]: value }), undefined))
      expect(got.global).toBe(want)
    }
  })

  test("a flag wins over the saved value, and the global cap fits under the file limit", async () => {
    const s = saved({ [MAX_CONNECTIONS_KEY]: "9000", [MAX_CONNECTIONS_PER_IP_KEY]: "9" })
    expect(await Effect.runPromise(connectionLimits({ global: 50, perIp: 3 }, s, undefined))).toEqual({
      global: 50,
      perIp: 3
    })
    expect(await Effect.runPromise(connectionLimits({}, s, 1024))).toEqual({ global: 1024 - 128, perIp: 9 })
  })

  test("the open file limit is read", () => {
    const n = openFileLimit()
    expect(n).toBeDefined()
    expect(n!).toBeGreaterThan(0)
  })
})

test("a service-managed gateway never prints a link", () => {
  expect(firstRunLinkAllowed(false, false, "service-token")).toBe(false)
  expect(firstRunLinkAllowed(true, false, "")).toBe(false)
  expect(firstRunLinkAllowed(false, true, "")).toBe(false)
  expect(firstRunLinkAllowed(false, false, "")).toBe(true)
})

describe("url.PathUnescape", () => {
  test.each([
    ["a%2Fb", "a/b"],
    ["plain", "plain"],
    ["%ff", "�"],
    ["%zz", undefined],
    ["50%", undefined]
  ])("%s", (raw, want) => {
    expect(pathUnescape(raw)).toBe(want)
  })

  test("a model id that doesn't unescape is empty in the audit line", () => {
    expect(modelIdFromPath("/_localbase/models/org%2Fm/unload", "/unload")).toBe("org/m")
    expect(modelIdFromPath("/_localbase/models/bad%zz/unload", "/unload")).toBe("")
    // decodeURIComponent refuses this; Go's PathUnescape does not.
    expect(modelIdFromPath("/_localbase/models/m%ff/placement", "/placement")).toBe("m�")
  })
})

// These are what serve applies when it starts, so they are what a published configuration needs back.
test("running overrides are the environment and the flag", () => {
  const withEnv = (env: Record<string, string>, e: Effect.Effect<void>) =>
    Effect.runSync(e.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))))
  const env = { LOCALBASE_HOST: "from-env.example", LOCALBASE_PORT: "25401" }
  const c = { ...emptyConfig(), host: "saved.example", port: 1 }
  withEnv(env, runningOverrides("")(c))
  expect([c.host, c.port]).toEqual(["from-env.example", 25401])
  const d = { ...emptyConfig(), host: "saved.example", port: 1 }
  withEnv(env, runningOverrides("from-flag.example")(d))
  // The flag wins for the host, as at startup.
  expect([d.host, d.port]).toEqual(["from-flag.example", 25401])
  // An environment that changed since is logged, and leaves that value saved.
  const e = { ...emptyConfig(), host: "saved.example", port: 1 }
  withEnv({ LOCALBASE_PORT: "many" }, runningOverrides("from-flag.example")(e))
  expect([e.host, e.port]).toEqual(["from-flag.example", 1])
})

test("a stop is stuck only in a development build with LOCALBASE_LAB_STOP_STUCK set", async () => {
  const saved = process.env[LAB_STOP_STUCK_ENV]
  try {
    delete process.env[LAB_STOP_STUCK_ENV]
    expect(Exit.isSuccess(await Effect.runPromiseExit(labStopStuck))).toBe(true)
    process.env[LAB_STOP_STUCK_ENV] = "1"
    // Tests run as a development build: the stop never returns.
    const stuck = await Effect.runPromise(Effect.timeoutOption(labStopStuck, "50 millis"))
    expect(stuck._tag).toBe(releaseBuild() ? "Some" : "None")
  } finally {
    if (saved === undefined) delete process.env[LAB_STOP_STUCK_ENV]
    else process.env[LAB_STOP_STUCK_ENV] = saved
  }
})

/** run.ts's source: serve has no smaller piece a test could build, so these read it (as Go reads run.go). */
const RUN_SOURCE = fs.readFileSync(join(import.meta.dir, "../../src/gatewayrun/run.ts"), "utf8")

// serve gives the Browser the app's style sheet where it builds it, on the very next statement and
// nowhere else, so auth's sign-in pages link the same versioned app.css as the UI's own.
test("serve gives the Browser the app's style sheet", () => {
  const lines = RUN_SOURCE.split("\n").map((l) => l.trim())
  const at = lines.findIndex((l) => /^const (\w+) = new Browser\(/.test(l))
  expect(at).toBeGreaterThanOrEqual(0)
  const name = /^const (\w+) = new Browser\(/.exec(lines[at] ?? "")?.[1]
  expect(lines[at + 1]?.startsWith(`${name}.stylesheet = stylesheetURL()`)).toBe(true)
  expect(RUN_SOURCE.match(/\.stylesheet\s*=/g)?.length).toBe(1)
})

// Every gateway Config field serve sets: a field left out is a failure here and not a gateway that
// quietly runs without it. Go's Log is the run's logger here (Effect's), and its Root is r.
test("serve sets the gateway fields it did", () => {
  const start = RUN_SOURCE.indexOf("yield* Server.make({")
  expect(start).toBeGreaterThan(0)
  let depth = 0
  let end = start + "yield* Server.make(".length
  for (; end < RUN_SOURCE.length; end++) {
    const ch = RUN_SOURCE[end]
    if (ch === "{" || ch === "(") depth++
    if (ch === "}" || ch === ")") depth--
    if (depth === 0) break
  }
  const body = RUN_SOURCE.slice(start + "yield* Server.make({".length, end - 1)
  // The literal's top-level entries, split at the commas outside any bracket or string.
  const entries: Array<string> = []
  depth = 0
  let entry = ""
  let quote = ""
  for (const ch of body) {
    if (quote !== "") {
      if (ch === quote) quote = ""
    } else if (ch === '"' || ch === "`") quote = ch
    else if ("{([".includes(ch)) depth++
    else if ("})]".includes(ch)) depth--
    if (depth === 0 && quote === "" && ch === ",") {
      entries.push(entry)
      entry = ""
    } else entry += ch
  }
  entries.push(entry)
  const keys = entries
    .map((e) => e.replace(/\/\/.*$/gm, "").trim())
    .filter((e) => e !== "")
    .map((e) => /^(\w+)/.exec(e)?.[1] ?? e)
  expect(keys.sort()).toEqual(
    [
      "browser",
      "catalog",
      "image",
      "library",
      "llm",
      "loginPages",
      "logOutages",
      "memory",
      "memoryGB",
      "noAuth",
      "onReady",
      "otel",
      "overrides",
      "placement",
      "resolver",
      "root",
      "runMemoryLimit",
      "runsMemoryLimit",
      "store",
      "stt",
      "tts",
      "ui",
      "updates",
      "usage",
      "video",
      "videoJobs",
      "voices"
    ].sort()
  )
})

// serve closes the gateway after its ordered stop: the runs and management are stopped first, each
// in its own way, and close comes after both.
test("serve closes the gateway last", () => {
  const close = RUN_SOURCE.lastIndexOf("server.close()")
  expect(close).toBeGreaterThan(0)
  for (const before of ["server.stopRuns(5000)", "server.stopManagement("]) {
    const at = RUN_SOURCE.indexOf(before)
    expect(at).toBeGreaterThan(0)
    expect(at).toBeLessThan(close)
  }
})

// A process loses its locks on the database when it closes any descriptor on that file, whatever
// opened it, and the gateway's lock is what tells another process it's attached. src/backup opens and
// closes the files it hashes, the database among them, so nothing the gateway runs may reach it.
test("the run never reaches src/backup", () => {
  const SRC = join(import.meta.dir, "../../src")
  const seen = new Set<string>()
  const walk = (file: string) => {
    if (seen.has(file)) return
    seen.add(file)
    const text = fs.readFileSync(file, "utf8")
    for (const m of text.matchAll(/(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]+)"/g)) {
      const spec = m[1]
      if (spec === undefined) continue
      const target = resolve(dirname(file), spec)
      if (fs.existsSync(target) && fs.statSync(target).isFile()) walk(target)
    }
  }
  walk(join(SRC, "gatewayrun/run.ts"))
  const rel = [...seen].map((f) => relative(SRC, f))
  expect(rel.filter((f) => f.startsWith("backup/"))).toEqual([])
  // The check means nothing if the list isn't the gateway's.
  for (const want of ["gateway/server.ts", "store/store.ts", "runtime/llm.ts"]) expect(rel).toContain(want)
})

// Go's stop timers are stopped by defers that run after the deferred stopUsage, so the usage
// recorder's last flush is inside the 13.5 s too: the finalizer that clears them is added before the
// recorder starts (finalizers run in reverse), and the stop itself never clears them.
test("the stop deadline covers the usage recorder's last flush", () => {
  const clears = RUN_SOURCE.indexOf("stopTimers.splice(0).forEach(clearTimeout)")
  const usage = RUN_SOURCE.indexOf("yield* usage.start")
  expect(clears).toBeGreaterThan(0)
  expect(usage).toBeGreaterThan(clears)
  expect(RUN_SOURCE).not.toMatch(/clearTimeout\((kill|giveUp)\)/)
})

describe("a listener that fails after it serves", () => {
  // Go's Serve retries a temporary accept error (too many open files, a connection reset before it
  // was accepted) and returns any other: node goes on accepting after any, so only the others stop it.
  test.each([
    ["EMFILE", true],
    ["ENFILE", true],
    ["ECONNABORTED", true],
    ["ECONNRESET", true],
    ["EINTR", true],
    ["EBADF", false],
    ["EINVAL", false],
    [undefined, false]
  ])("%s is temporary: %p", (code, want) => {
    const err = Object.assign(new Error("accept"), code === undefined ? {} : { code })
    expect(temporaryAcceptError(err)).toBe(want)
  })

  test("the run fails with Go's message", () => {
    const err = new ListenerFailed({ cause: new Error("accept tcp 127.0.0.1:8080: bad file descriptor") })
    expect(err.message).toBe("listener failed: accept tcp 127.0.0.1:8080: bad file descriptor")
  })
})
