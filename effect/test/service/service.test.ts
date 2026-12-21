// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/service: service_test.go, units_test.go (against testdata/units.json), stderr_prepare_test.go,
 * default_root_test.go, remove_test.go, wait_stopped_test.go and local_client_test.go.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { lockAs } from "../../src/root/lock.ts"
import { defaultRoot, Root } from "../../src/root/root.ts"
import { UnsafeFileError } from "../../src/safefile/safefile.ts"
import {
  type CommandResult,
  executable,
  Manager,
  refuseDefaultRootInTest,
  waitStopped
} from "../../src/service/manager.ts"
import {
  domain,
  installedInvocation,
  type Metadata,
  manifestPath,
  metadataFor,
  newDefinition,
  parseLaunchctl,
  parseLaunchdEnabled,
  quoteSystemd,
  readManifest,
  renderLaunchd,
  renderSystemd,
  ServiceError,
  target,
  writeDefinition
} from "../../src/service/service.ts"
import { answersReady, readHealth, verifiedOwnerState } from "../../src/service/status.ts"
import { REPO } from "../fixture.ts"
import {
  answerAsTheGateway,
  describeRequest,
  env,
  failure,
  newRoot,
  nonLoopbackIPv4,
  ok,
  ownedRootAt,
  recordingProxy,
  resetEnv,
  tempDir
} from "./helpers.ts"

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

test("TestParseLaunchctl", () => {
  const out =
    "gui/501/com.localbase.gateway.x = {\n\tactive count = 1\n\tstate = running\n\tpid = 4242\n\tlast exit code = (never exited)\n\tendpoints = {\n\t\tstate = nested\n\t}\n}\n"
  expect(parseLaunchctl(out)).toEqual({ state: "running", pid: 4242, lastExit: undefined })
  expect(parseLaunchctl("x = {\n\tstate = running\n\tstate = waiting\n}\n")).toBeInstanceOf(ServiceError)
  expect(parseLaunchctl("x = {\n\tstate = running\n")).toBeInstanceOf(ServiceError)
  expect(parseLaunchctl("x = {\n\tstate = waiting\n\tlast exit code = 78\n}\n")).toMatchObject({ lastExit: 78 })
})

test("TestParseLaunchdEnabled", () => {
  const out =
    'disabled services = {\n\t"com.localbase.gateway.a" => enabled\n\t"com.localbase.gateway.b" => disabled\n}\n'
  expect(parseLaunchdEnabled(out, "com.localbase.gateway.a")).toBe(true)
  expect(parseLaunchdEnabled(out, "com.localbase.gateway.b")).toBe(false)
  expect(parseLaunchdEnabled(out, "other")).toBeUndefined()
})

test("TestRenderSystemd", () => {
  const got = renderSystemd(
    { serviceId: "com.localbase.gateway.h" },
    { program: "/opt/local base/lb", arguments: ["--root", "/r 1", "serve"] },
    "/r 1",
    "tok",
    { OTEL_TRACES_SAMPLER: "always_on", OTEL_EXPORTER_OTLP_ENDPOINT: "http://x:4318" }
  )
  for (const want of [
    `ExecStart="/opt/local base/lb" "--root" "/r 1" "serve"`,
    `WorkingDirectory=/r\\x201`,
    `Environment="LOCALBASE_SERVICE_TOKEN=tok"`,
    'Environment="OTEL_EXPORTER_OTLP_ENDPOINT=http://x:4318"\nEnvironment="OTEL_TRACES_SAMPLER=always_on"'
  ]) {
    expect(got).toContain(want)
  }
  expect(quoteSystemd(`a$b%c"d\\e`, true)).toBe(`"a$$b%%c\\"d\\\\e"`)
})

// The systemd user unit and the launchd plist for awkward paths, arguments and telemetry, byte for
// byte as TS renders them (tools/golden/service-units.ts).
test("TestUnitsMatchTS", async () => {
  const g = JSON.parse(fs.readFileSync(join(REPO, "internal/service/testdata/units.json"), "utf8")) as {
    readonly hash: string
    readonly cases: ReadonlyArray<{
      readonly name: string
      readonly program: string
      readonly args: ReadonlyArray<string>
      readonly root: string
      readonly otel: Record<string, string>
      readonly token: string
      readonly systemd: string
      readonly launchd: string
    }>
  }
  expect(g.cases.length).toBeGreaterThan(0)
  for (const c of g.cases) {
    const inv = { program: c.program, arguments: c.args }
    const m = { serviceId: "com.localbase.gateway." + g.hash }
    expect([c.name, renderSystemd(m, inv, c.root, c.token, c.otel)]).toEqual([c.name, c.systemd])
    expect([c.name, await ok(renderLaunchd(m, inv, c.root, c.token, c.otel))]).toEqual([c.name, c.launchd])
  }
})

// launchd opens the stderr path itself, so preparing it must not create or touch anything through a
// planted link.
test("TestPrepareStderrRefusesALink", async () => {
  let root = tempDir()
  const logs = join(root, "logs")
  fs.mkdirSync(logs, { mode: 0o700 })
  const victim = join(tempDir(), "victim")
  fs.writeFileSync(victim, "mine", { mode: 0o644 })
  fs.symlinkSync(victim, join(logs, "service-stderr.log"))
  const metadata: Metadata = {
    platform: "darwin",
    manager: "launchd",
    serviceId: "x",
    unitName: "x",
    definitionPath: join(tempDir(), "unit.plist")
  }
  const d = {
    metadata,
    contents: "x",
    manifest: (await ok(newDefinition(root, { program: "/p", arguments: [] }, "t"))).manifest
  }
  expect(await failure(writeDefinition(d, root))).toBeInstanceOf(UnsafeFileError)
  expect(fs.readFileSync(victim, "utf8")).toBe("mine")
  expect(fs.existsSync(metadata.definitionPath)).toBe(false)

  // A normal root gets the private file.
  root = tempDir()
  expect(await failure(writeDefinition(d, root))).toBeUndefined()
  expect(fs.statSync(join(root, "logs", "service-stderr.log")).mode & 0o777).toBe(0o600)
})

/**
 * A Manager standing in for launchctl or systemctl with the service installed and not running,
 * accepting every change asked of it. calls is every command it was asked to run.
 */
const stoppedManager = () => {
  const calls: Array<ReadonlyArray<string>> = []
  const g = new Manager((args) =>
    Effect.sync((): CommandResult => {
      calls.push([...args])
      const joined = args.slice(1).join(" ")
      if (args.length >= 3 && args[1] === "print" && (args[2] ?? "").split("/").length - 1 === 2) {
        return { code: 113, stdout: "", stderr: "Could not find service" } // launchd: not loaded
      }
      if (joined.includes("--user show ")) {
        return {
          code: 0,
          stdout: "LoadState=not-found\nActiveState=inactive\nSubState=dead\nMainPID=0\nNRestarts=0\n",
          stderr: ""
        }
      }
      if (joined.includes("is-enabled")) return { code: 1, stdout: "disabled\n", stderr: "" }
      return { code: 0, stdout: "", stderr: "" }
    })
  )
  return { g, calls }
}

// A test run is refused the default root before any command runs. HOME is a scratch directory here,
// so "the default root" is too, and nothing real is reached even if the refusal were gone.
test("TestATestIsRefusedTheDefaultRoot", async () => {
  resetEnv()
  const { g, calls } = stoppedManager()
  const r = new Root(await ok(defaultRoot))
  const ops: Array<[string, Effect.Effect<unknown, unknown>]> = [
    ["stopWithin", g.stopWithin(r)],
    ["remove", g.remove(r)],
    // start takes the root's lease before it refuses: under the scratch environment, that is scratch too.
    ["start", g.start(r, false, false)]
  ]
  for (const [name, op] of ops) {
    expect([name, errorText(await failure(op))]).toEqual([
      name,
      `A test tried to manage the service on the default root ${r.dir}. Give it a scratch root.`
    ])
  }
  expect(calls).toEqual([])
  expect(await failure(refuseDefaultRootInTest(tempDir()))).toBeUndefined()
})

const skipAsRoot = process.getuid?.() === 0

/** A scratch root with a service definition and manifest, under a scratch home. */
const installed = async () => {
  resetEnv()
  const r = await newRoot()
  const m = await ok(metadataFor(r.dir))
  for (const p of [m.definitionPath, manifestPath(r.dir)]) {
    fs.mkdirSync(dirname(p), { recursive: true, mode: 0o700 })
    fs.writeFileSync(p, "{}", { mode: 0o600 })
  }
  return { r, m }
}

/** Makes a file's directory refuse to let it go; returns the undo. */
const keep = (path: string) => {
  fs.chmodSync(dirname(path), 0o500)
  return () => fs.chmodSync(dirname(path), 0o700)
}

describe("remove", () => {
  // A definition that stays would start the service again at the next login, so a removal that
  // leaves it says so, and doesn't report the service removed.
  test.skipIf(skipAsRoot)("TestRemovingAServiceSaysItsDefinitionStayed", async () => {
    const { r, m } = await installed()
    const undo = keep(m.definitionPath)
    try {
      expect(errorText(await failure(stoppedManager().g.remove(r)))).toBe(
        `Stopped the LocalBase service, but could not remove its definition, ${m.definitionPath}: permission denied. ` +
          "Remove that file by hand, or the service may start again at the next login."
      )
      expect(fs.existsSync(m.definitionPath)).toBe(true)
    } finally {
      undo()
    }
  })

  // A manifest that stays keeps LocalBase reporting a service, so that is said too.
  test.skipIf(skipAsRoot)("TestRemovingAServiceSaysItsManifestStayed", async () => {
    const { r, m } = await installed()
    const undo = keep(manifestPath(r.dir))
    try {
      expect(errorText(await failure(stoppedManager().g.remove(r)))).toBe(
        `Stopped the LocalBase service, but could not remove ${manifestPath(r.dir)}: permission denied. ` +
          "Remove that file by hand, or LocalBase will still report a service here."
      )
      expect(fs.existsSync(m.definitionPath)).toBe(false)
    } finally {
      undo()
    }
  })

  // Files already gone are what removing wants, and aren't errors.
  test("TestRemovingAServiceWithNothingLeftIsFine", async () => {
    const { r, m } = await installed()
    for (const p of [m.definitionPath, manifestPath(r.dir)]) fs.rmSync(p)
    expect(await failure(stoppedManager().g.remove(r))).toBeUndefined()
  })

  // os.Remove removes an empty directory too, and a failure gives Go's errno text alone.
  test("a definition that is an empty directory is removed; a full one gives Go's text", async () => {
    const { r, m } = await installed()
    fs.rmSync(m.definitionPath)
    fs.mkdirSync(m.definitionPath)
    expect(await failure(stoppedManager().g.remove(r))).toBeUndefined()
    expect(fs.existsSync(m.definitionPath)).toBe(false)
    const again = await installed()
    fs.rmSync(again.m.definitionPath)
    fs.mkdirSync(join(again.m.definitionPath, "inside"), { recursive: true })
    expect(errorText(await failure(stoppedManager().g.remove(again.r)))).toBe(
      `Stopped the LocalBase service, but could not remove its definition, ${again.m.definitionPath}: directory not empty. ` +
        "Remove that file by hand, or the service may start again at the next login."
    )
    fs.rmSync(again.m.definitionPath, { recursive: true })
  })

  // Every command a removal runs goes through the Manager it was asked of, in Go's order.
  test("TestRemoveRunsEveryCommandThroughItsManager", async () => {
    const { r, m } = await installed()
    const { g, calls } = stoppedManager()
    const inspected = await ok(g.remove(r))
    expect(inspected.service.state).toBe("not_installed")
    const inspect: Array<Array<string>> =
      m.manager === "launchd"
        ? [
            ["print", domain()],
            ["print", target(m)],
            ["print-disabled", domain()]
          ]
        : [
            [
              "--user",
              "show",
              m.unitName,
              "--property=LoadState,ActiveState,SubState,MainPID,ExecMainCode,ExecMainStatus,NRestarts",
              "--no-pager"
            ],
            ["--user", "is-enabled", m.unitName]
          ]
    const want = [
      ...inspect, // stopManaged
      ...inspect, // stopManager, before
      m.manager === "launchd" ? ["disable", target(m)] : ["--user", "disable", m.unitName],
      ...inspect, // the poll: stopped
      ...(m.manager !== "launchd" ? [["--user", "daemon-reload"]] : []),
      ...inspect // the final inspect
    ].map((c) => [executable(m), ...c].join(" "))
    expect(calls.map((c) => c.join(" "))).toEqual(want)
  })
})

// The stop is confirmed when the root has no owner and no backend port answers; else it says which
// is left once the time is up.
test("TestWaitStopped", async () => {
  const r = await newRoot()
  const never = () => Effect.succeed(false)
  expect(await failure(waitStopped(r, [9000], never, 1000))).toBeUndefined()
  const always = () => Effect.succeed(true)
  expect(errorText(await failure(waitStopped(r, [9000, 9002], always, 300)))).toBe(
    "something still listens on backend port 9000, 9002"
  )
  let calls = 0
  const goneSoon = () => Effect.sync(() => ++calls < 3)
  expect(await failure(waitStopped(r, [9000], goneSoon, 5000))).toBeUndefined()
  const release = await ok(lockAs(r, "127.0.0.1", 25411, "", ""))
  try {
    expect(errorText(await failure(waitStopped(r, [], never, 300)))).toBe("the gateway did not stop")
  } finally {
    await ok(release)
  }
})

// Nothing that talks to the owner follows a redirect. Here the recorded address redirects every
// route to a server that answers exactly as the real gateway would, so following it would prove the
// owner, read its health and its readiness, and hand that server the instance token.
test("TestTheOwnerProbesFollowNoRedirect", async () => {
  const elsewhere: Array<string> = []
  const other = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      elsewhere.push(describeRequest(req))
      return answerAsTheGateway(req)
    }
  })
  try {
    const { root, owner } = await ownedRootAt("127.0.0.1", (req) =>
      Response.redirect(`http://127.0.0.1:${other.port}${new URL(req.url).pathname}`, 307)
    )
    expect((await ok(verifiedOwnerState(root))).state).toBe("unknown")
    expect(await ok(readHealth(owner))).toBeUndefined()
    expect(await ok(answersReady(`http://127.0.0.1:${owner.port}/health`))).toBe(false)
    expect(elsewhere).toEqual([])
  } finally {
    void other.stop(true)
  }
})

test("a proven owner is active, an unproven one unknown", async () => {
  const { root } = await ownedRootAt("127.0.0.1", answerAsTheGateway)
  expect(await ok(verifiedOwnerState(root))).toMatchObject({ state: "active", detail: "" })
  const { root: other } = await ownedRootAt("127.0.0.1", () => Response.json({ instanceId: "someone-else" }))
  expect(await ok(verifiedOwnerState(other))).toMatchObject({
    state: "unknown",
    detail: "gateway process is present but did not prove its instance identity"
  })
})

// Nothing that talks to the owner goes through HTTP_PROXY. The probes run in a process of their own
// with HTTP_PROXY set from the start, against a gateway on a non-loopback address of this machine
// (Bun's own fetch would proxy loopback too, but Go's never does, so this keeps Go's test). The
// "proxy" forwards what it gets, so a proxied probe would still succeed; only its record shows it.
const host = nonLoopbackIPv4()
test.skipIf(host === "")("TestTheOwnerProbesDoNotGoThroughAProxy", async () => {
  const { root } = await ownedRootAt(host, (req) =>
    new URL(req.url).pathname === "/through-the-client" ? Response.json({}) : answerAsTheGateway(req)
  )
  const proxy = recordingProxy()
  const child = Bun.spawn(["bun", join(import.meta.dir, "probe.ts"), root.dir], {
    env: { ...process.env, ...env, HTTP_PROXY: proxy.url, http_proxy: proxy.url, NO_PROXY: "", no_proxy: "" },
    stdout: "pipe",
    stderr: "pipe"
  })
  const out = await new Response(child.stdout).text()
  expect(await child.exited).toBe(0)
  const line = out.split("\n").find((l) => l.startsWith("RESULT "))
  expect(JSON.parse(line?.slice("RESULT ".length) ?? "null")).toEqual({
    state: "active",
    detail: "",
    health: true,
    ready: true,
    called: 200
  })
  expect(proxy.seen).toEqual([])
})

test("manifests: missing, invalid and valid, as Go reads them", async () => {
  const dir = tempDir()
  expect(readManifest(dir).state).toBe("missing")
  fs.mkdirSync(join(dir, "service"))
  const write = (v: unknown) => fs.writeFileSync(manifestPath(dir), JSON.stringify(v))
  const valid = {
    version: 1,
    root: dir,
    rootHash: "h",
    manager: "launchd",
    serviceId: "s",
    definitionPath: "/d",
    definitionFingerprint: "f",
    serviceToken: "t",
    invocation: { program: "/p", arguments: ["--root", dir, "serve"], serviceToken: "t" }
  }
  write(valid)
  expect(readManifest(dir).state).toBe("valid")
  expect(installedInvocation(dir)).toEqual({ program: "/p", arguments: ["--root", dir, "serve"] })
  write({ ...valid, extra: 1 })
  expect(readManifest(dir).state).toBe("invalid") // DisallowUnknownFields
  write({ ...valid, version: 2 })
  expect(readManifest(dir).state).toBe("invalid")
  write({ ...valid, serviceToken: "" })
  expect(readManifest(dir).state).toBe("invalid")
  write({ ...valid, ServiceToken: "t", serviceToken: undefined })
  expect(readManifest(dir).state).toBe("valid") // keys match case-insensitively
  expect(installedInvocation(join(dir, "nowhere"))).toBeUndefined()
})

test("a definition is written with its manifest, which records it", async () => {
  resetEnv({ OTEL_TRACES_SAMPLER: "always_on" })
  const r = await newRoot()
  const d = await ok(newDefinition(r.dir, { program: "/p", arguments: ["--root", r.dir, "serve"] }, "tok"))
  expect(d.contents).toContain("OTEL_TRACES_SAMPLER")
  expect(await failure(writeDefinition(d, r.dir))).toBeUndefined()
  expect(fs.readFileSync(d.metadata.definitionPath, "utf8")).toBe(d.contents)
  const m = readManifest(r.dir)
  expect(m.state).toBe("valid")
  expect(m.manifest).toEqual(d.manifest)
  expect(Object.keys(JSON.parse(fs.readFileSync(manifestPath(r.dir), "utf8")) as object)).toEqual([
    "version",
    "root",
    "rootHash",
    "manager",
    "serviceId",
    "definitionPath",
    "definitionFingerprint",
    "serviceToken",
    "invocation"
  ])
  resetEnv()
})

test("inspect: a foreground gateway, proven and ready", async () => {
  resetEnv()
  const { root } = await ownedRootAt("127.0.0.1", answerAsTheGateway)
  const i = await ok(stoppedManager().g.inspect(root, false))
  expect(i.service.state).toBe("foreground")
  expect(i.service.pid).toBe(process.pid)
  expect(i.gateway.state).toBe("ready")
  expect(i.gateway.health).toEqual({ status: "ok" })
  expect(i.service.baseUrl).toStartWith("http://127.0.0.1:")
})
