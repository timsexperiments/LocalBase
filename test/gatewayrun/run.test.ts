// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The pieces `serve` is composed from. Whole runs are in serve.test.ts and test/gateway.test.ts. */
import { afterEach, describe, expect, test } from "bun:test"
import { ConfigProvider, Effect, Fiber } from "effect"
import * as fs from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { makeBrowser } from "../../src/gatewayrun/gateway.ts"
import {
  connectionLimits,
  firstRunLinkAllowed,
  labStopStuck,
  preflight,
  runningOverrides
} from "../../src/gatewayrun/run.ts"
import { type Running, stopInOrder } from "../../src/gatewayrun/shutdown.ts"
import { startRefusalPath } from "../../src/obs/rootfiles.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { MAX_CONNECTIONS_KEY, MAX_CONNECTIONS_PER_IP_KEY } from "../../src/store/settings.ts"
import * as Store from "../../src/store/store.ts"
import { releaseBuild } from "../../src/version/version.ts"
import { stylesheetURL } from "../../src/web/assets.ts"
import { cleanupStack } from "../fixture.ts"

const undo = cleanupStack()
afterEach(undo.run)

const withEnvironment = (env: Record<string, string>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))

test("a log that's a planted link refuses the start and is noted, until a start passes", async () => {
  const root = undo.dir()
  const log = join(root, "logs", "events.jsonl")
  const target = join(undo.dir(), "elsewhere.jsonl")
  fs.writeFileSync(target, "")
  fs.mkdirSync(dirname(log))
  fs.symlinkSync(target, log)
  expect(await Effect.runPromise(Effect.flip(preflight(root)))).toMatchObject({
    _tag: "UnsafeFileError",
    message: expect.stringContaining("symbolic link")
  })
  expect([fs.existsSync(startRefusalPath(root)), fs.readFileSync(target, "utf8")]).toEqual([true, ""])
  fs.rmSync(log)
  await Effect.runPromise(preflight(root))
  expect(fs.existsSync(startRefusalPath(root))).toBe(false)
})

test.each<[string, { global?: number; perIp?: number }, string | undefined, number | undefined, number, number]>([
  ["nothing", {}, undefined, undefined, 4096, 9],
  ["what's saved", {}, "100", undefined, 100, 9],
  ["no limit", {}, "0", undefined, 0, 9],
  ["a saved number that isn't one", {}, "many", undefined, 4096, 9],
  ["a saved number below none", {}, "-1", undefined, 4096, 9],
  ["flags over what's saved", { global: 50, perIp: 3 }, "9000", undefined, 50, 3],
  ["fewer than the files that may be open", {}, "9000", 1024, 1024 - 128, 9]
])("connections are capped by %s", async (_, flags, stored, openFiles, global, perIp) => {
  const saved: Record<string, string | undefined> = { [MAX_CONNECTIONS_KEY]: stored, [MAX_CONNECTIONS_PER_IP_KEY]: "9" }
  const limits = connectionLimits(flags, (key) => Effect.succeed(saved[key]), openFiles)
  expect(await Effect.runPromise(limits)).toEqual({ global, perIp })
})

test.each([
  ["a plain one", false, false, "", true],
  ["a service", false, false, "service-token", false],
  ["one without authentication", true, false, "", false],
  ["one people sign in to already", false, true, "", false]
])("a first run prints a sign-in link when it's %s", (_, noAuth, signIn, serviceToken, want) => {
  expect(firstRunLinkAllowed(noAuth, signIn, serviceToken)).toBe(want)
})

test("a running gateway takes the flag, then the environment as long as it's valid, then what's saved", () => {
  const applied = (env: Record<string, string>, llmHost: string) => {
    const c = { ...emptyConfig(), llmHost: "saved.example", llmPort: 1 }
    Effect.runSync(runningOverrides(llmHost)(c).pipe(withEnvironment(env)))
    return [c.llmHost, c.llmPort]
  }
  const env = { LOCALBASE_LLM_HOST: "env.example", LOCALBASE_LLM_PORT: "25401" }
  expect(applied(env, "")).toEqual(["env.example", 25401])
  expect(applied(env, "flag.example")).toEqual(["flag.example", 25401])
  expect(applied({ LOCALBASE_LLM_PORT: "many" }, "")).toEqual(["saved.example", 1])
})

test("the sign-in pages link the app's style sheet", async () => {
  const root = undo.dir()
  const store = await Effect.runPromise(Store.open(join(root, "local-base.db")))
  undo.add(() => Effect.runPromise(store.close))
  expect((await Effect.runPromise(makeBrowser(store, root, false))).stylesheet).toBe(stylesheetURL())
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
    ...["begin", "llm loads", "media loads", "runs", "monitor", "listener", "video jobs"],
    ...["install", "imports", "llm", "media", "held-back", "gateway"]
  ])
})

test("a stop is stuck only in a development build that's told to be", async () => {
  const stops = async (env: Record<string, string>) =>
    (await Effect.runPromise(labStopStuck.pipe(Effect.timeoutOption("50 millis"), withEnvironment(env))))._tag
  expect(await stops({})).toBe("Some")
  expect(await stops({ LOCALBASE_LAB_STOP_STUCK: "1" })).toBe(releaseBuild() ? "Some" : "None")
})

describe("a run", () => {
  const SRC = join(import.meta.dir, "../../src")
  const reachedFrom = (entry: string) => {
    const seen = new Set<string>()
    const walk = (file: string) => {
      if (seen.has(file)) return
      seen.add(file)
      for (const [, path = ""] of fs
        .readFileSync(file, "utf8")
        .matchAll(/(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]+)"/g)) {
        const target = resolve(dirname(file), path)
        if (fs.statSync(target, { throwIfNoEntry: false })?.isFile()) walk(target)
      }
    }
    walk(join(SRC, entry))
    return [...seen].map((file) => relative(SRC, file))
  }

  test("never reaches the backup code, which would drop the database's locks by closing its files", () => {
    const reached = reachedFrom("gatewayrun/run.ts")
    expect(reached).toEqual(expect.arrayContaining(["gateway/server.ts", "store/store.ts", "runtime/llm.ts"]))
    expect(reached.filter((file) => file.startsWith("backup/"))).toEqual([])
  })
})
