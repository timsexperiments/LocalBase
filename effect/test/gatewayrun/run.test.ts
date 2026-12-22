// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The pieces `serve` is composed from. Whole runs are in serve.test.ts and test/gateway.test.ts. */
import { describe, expect, test } from "bun:test"
import { Effect, ConfigProvider, Exit, Fiber } from "effect"
import * as fs from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { openFileLimit } from "../../src/gateway/filelimit.ts"
import { startRefusalPath } from "../../src/obs/rootfiles.ts"
import {
  connectionLimits,
  firstRunLinkAllowed,
  LAB_STOP_STUCK_ENV,
  labStopStuck,
  ListenerFailed,
  preflight,
  ROOT_REFUSAL,
  rootRefusal,
  runningOverrides
} from "../../src/gatewayrun/run.ts"
import { makeBrowser } from "../../src/gatewayrun/gateway.ts"
import { type Running, stopInOrder } from "../../src/gatewayrun/shutdown.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { MAX_CONNECTIONS_KEY, MAX_CONNECTIONS_PER_IP_KEY } from "../../src/store/settings.ts"
import * as Store from "../../src/store/store.ts"
import { releaseBuild } from "../../src/version/version.ts"
import { stylesheetURL } from "../../src/web/assets.ts"
import { makeRoot, tempDir } from "../fixture.ts"

test("as root only when asked to", () => {
  expect(rootRefusal({ effectiveUid: () => 0 })?.message).toBe(ROOT_REFUSAL)
  expect(rootRefusal({ effectiveUid: () => 0, allowRoot: true })).toBeUndefined()
  expect(rootRefusal({ effectiveUid: () => 501 })).toBeUndefined()
})

describe("before the log opens", () => {
  test("a planted link refuses the start, and the refusal is noted once", async () => {
    const root = tempDir()
    const target = join(tempDir(), "elsewhere.jsonl")
    fs.writeFileSync(target, "")
    fs.mkdirSync(join(root, "logs"), { mode: 0o700 })
    fs.symlinkSync(target, join(root, "logs", "events.jsonl"))
    const first = await Effect.runPromise(Effect.flip(preflight(root)))
    expect(first._tag).toBe("UnsafeFileError")
    expect(first.message).toContain("symbolic link")
    expect(fs.existsSync(startRefusalPath(root))).toBe(true)
    expect(fs.readFileSync(target, "utf8")).toBe("")
  })

  test("a root that passes clears the note", async () => {
    const root = tempDir()
    fs.mkdirSync(join(root, "runtime"), { mode: 0o700 })
    fs.writeFileSync(startRefusalPath(root), "{}", { mode: 0o600 })
    await Effect.runPromise(preflight(root))
    expect(fs.existsSync(startRefusalPath(root))).toBe(false)
  })
})

describe("connection caps", () => {
  const saved = (m: Record<string, string>) => (key: string) => Effect.succeed(m[key])

  test.each([
    [undefined, 4096],
    ["100", 100],
    ["0", 0],
    ["-1", 4096],
    ["many", 4096]
  ] as const)("a saved global cap of %p gives %p", async (value, want) => {
    const settings: Record<string, string> = value === undefined ? {} : { [MAX_CONNECTIONS_KEY]: value }
    const got = await Effect.runPromise(connectionLimits({}, saved(settings), undefined))
    expect(got).toEqual({ global: want, perIp: 256 })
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
    expect(openFileLimit()).toBeGreaterThan(0)
  })
})

test("a service-managed gateway never prints a link", () => {
  expect(firstRunLinkAllowed(false, false, "service-token")).toBe(false)
  expect(firstRunLinkAllowed(true, false, "")).toBe(false)
  expect(firstRunLinkAllowed(false, true, "")).toBe(false)
  expect(firstRunLinkAllowed(false, false, "")).toBe(true)
})

test("running overrides are the environment and the flag", () => {
  const apply = (env: Record<string, string>, llmHost: string) => {
    const c = { ...emptyConfig(), host: "saved.example", port: 1 }
    const provider = ConfigProvider.layer(ConfigProvider.fromEnv({ env }))
    Effect.runSync(runningOverrides(llmHost)(c).pipe(Effect.provide(provider)))
    return [c.host, c.port]
  }
  const env = { LOCALBASE_HOST: "from-env.example", LOCALBASE_PORT: "25401" }
  expect(apply(env, "")).toEqual(["from-env.example", 25401])
  expect(apply(env, "from-flag.example")).toEqual(["from-flag.example", 25401])
  // An environment that changed since startup is logged, and leaves the saved value.
  expect(apply({ LOCALBASE_PORT: "many" }, "from-flag.example")).toEqual(["from-flag.example", 1])
})

test("the sign-in pages link the app's style sheet", async () => {
  const { root, cleanup } = makeRoot()
  try {
    const browser = await Effect.runPromise(
      Effect.acquireUseRelease(
        Store.open(join(root, "local-base.db")),
        (store) => makeBrowser(store, root, false),
        (store) => store.close
      )
    )
    expect(browser.stylesheet).toBe(stylesheetURL())
  } finally {
    cleanup()
  }
})

test("a stop goes in order, and the gateway closes last", async () => {
  const done: Array<string> = []
  const step = (name: string) => Effect.sync(() => void done.push(name))
  const monitor = Effect.runFork(Effect.never.pipe(Effect.ensuring(step("monitor"))))
  const running: Running = {
    server: {
      stopping: () => done.push("stopping"),
      stopRuns: () => step("runs"),
      stopManagement: () => step("install"),
      logHeldBack: () => step("held-back"),
      close: () => step("gateway")
    },
    llm: { stopLoads: () => done.push("llm loads"), close: () => step("llm") },
    media: [{ stopLoads: () => done.push("media loads"), close: () => step("media") }],
    videoJobs: { shutdown: () => step("video jobs") },
    library: { stopImports: () => step("imports") },
    listening: { shutdown: () => step("listener") },
    monitors: [monitor]
  }
  await Effect.runPromise(stopInOrder(running, Date.now(), step("begin")))
  await Effect.runPromise(Fiber.await(monitor))
  expect(done).toEqual([
    "begin",
    "llm loads",
    "media loads",
    "runs",
    "monitor",
    "listener",
    "video jobs",
    "install",
    "imports",
    "llm",
    "media",
    "held-back",
    "gateway"
  ])
})

test("a stop is stuck only in a development build with LOCALBASE_LAB_STOP_STUCK set", async () => {
  const saved = process.env[LAB_STOP_STUCK_ENV]
  try {
    delete process.env[LAB_STOP_STUCK_ENV]
    expect(Exit.isSuccess(await Effect.runPromiseExit(labStopStuck))).toBe(true)
    process.env[LAB_STOP_STUCK_ENV] = "1"
    const stuck = await Effect.runPromise(Effect.timeoutOption(labStopStuck, "50 millis"))
    expect(stuck._tag).toBe(releaseBuild() ? "Some" : "None")
  } finally {
    if (saved === undefined) delete process.env[LAB_STOP_STUCK_ENV]
    else process.env[LAB_STOP_STUCK_ENV] = saved
  }
})

// Closing any descriptor on the database drops the process's locks on it, and the gateway's lock is
// what tells another process it's attached. src/backup opens and closes the files it hashes.
test("the run never reaches src/backup", () => {
  const SRC = join(import.meta.dir, "../../src")
  const seen = new Set<string>()
  const walk = (file: string) => {
    if (seen.has(file)) return
    seen.add(file)
    const text = fs.readFileSync(file, "utf8")
    for (const m of text.matchAll(/(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]+)"/g)) {
      const target = resolve(dirname(file), m[1] ?? "")
      if (fs.existsSync(target) && fs.statSync(target).isFile()) walk(target)
    }
  }
  walk(join(SRC, "gatewayrun/run.ts"))
  const reached = [...seen].map((f) => relative(SRC, f))
  expect(reached.filter((f) => f.startsWith("backup/"))).toEqual([])
  for (const want of ["gateway/server.ts", "store/store.ts", "runtime/llm.ts"]) expect(reached).toContain(want)
})

// A temporary accept error is retried; any other stops the run with this message.
test("a failed listener fails the run", () => {
  const err = new ListenerFailed({ cause: new Error("accept: bad file descriptor") })
  expect(err.message).toBe("listener failed: accept: bad file descriptor")
})
