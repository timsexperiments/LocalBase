// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The background service of a root: its definition, what the system's manager is asked, and whose gateway it is. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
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
  MANAGER_TIMEOUT_MS,
  SYSTEMD,
  waitStopped
} from "../../src/service/manager.ts"
import {
  installedInvocation,
  lastingPath,
  manifestPath,
  metadataFor,
  newDefinition,
  parseLaunchctl,
  parseLaunchdEnabled,
  readManifest,
  renderLaunchd,
  renderSystemd,
  ServiceError,
  target,
  writeDefinition
} from "../../src/service/service.ts"
import { answersReady, readHealth, verifiedOwnerState } from "../../src/service/status.ts"
import { cleanupStack } from "../fixture.ts"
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
  tempDir,
  writeOwner
} from "./helpers.ts"

const undo = cleanupStack()
afterEach(undo.run)
beforeEach(() => resetEnv())

const messageOf = async (e: Effect.Effect<unknown, unknown>) => {
  const err = await failure(e)
  return err instanceof Error ? err.message : err
}

describe("what launchctl prints", () => {
  test.each([
    ["\tstate = running\n\tpid = 4242\n\tlast exit code = (never exited)", { state: "running", pid: 4242 }],
    ["\tstate = waiting\n\tendpoints = {\n\t\tstate = nested\n\t}\n\tlast exit code = 78", { pid: 0, lastExit: 78 }],
    [
      "\tstate = running\n\tstate = waiting",
      new ServiceError({ message: "launchctl returned duplicate top-level state." })
    ],
    ["\tstate = running\n\topen = {", new ServiceError({ message: "launchctl returned malformed service state." })],
    ["\tpid = 1", new ServiceError({ message: "launchctl returned malformed service state." })]
  ])("of a service, %p, is %p", (fields, want) => {
    const got = parseLaunchctl(`gui/501/com.localbase.gateway.x = {\n${fields}\n}\n`)
    if (want instanceof ServiceError) expect(got).toEqual(want)
    else expect(got).toMatchObject(want)
  })

  test("of the disabled ones says which start at login", () => {
    const list = 'disabled services = {\n\t"gateway.a" => enabled\n\t"gateway.b" => disabled\n}\n'
    expect(["gateway.a", "gateway.b", "other"].map((id) => parseLaunchdEnabled(list, id))).toEqual([
      true,
      false,
      undefined
    ])
  })
})

describe("a definition", () => {
  const PROGRAM = `/opt/a$b%h c/<lb>&`
  const ROOT = `/r 1/%i;x/q"uo'te\\back/$HOME/zoë`
  const parts = [
    { serviceId: "com.localbase.gateway.x" },
    { program: PROGRAM, arguments: ["--root", ROOT, "serve"] },
    ROOT,
    "tok",
    { OTEL_TRACES_SAMPLER: "always_on", OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer $a %b" }
  ] as const

  test("for systemd quotes what systemd would read as its own", () => {
    const unit = renderSystemd(...parts)
    const lines = unit
      .split("\n")
      .filter((line) => /^(ExecStart|WorkingDirectory|Environment|UMask|Restart)=/.test(line))
    expect(lines).toEqual([
      `ExecStart="/opt/a$b%%h c/<lb>&" "--root" "/r 1/%%i;x/q\\"uo'te\\\\back/$$HOME/zoë" "serve"`,
      `WorkingDirectory=/r 1/%%i;x/q"uo'te\\back/$HOME/zoë`,
      "Restart=on-failure",
      "UMask=0077",
      `Environment="LOCALBASE_SERVICE_ID=com.localbase.gateway.x"`,
      `Environment="LOCALBASE_SERVICE_TOKEN=tok"`,
      `Environment="OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer $a %%b"`,
      `Environment="OTEL_TRACES_SAMPLER=always_on"`
    ])
  })

  test.each([
    ["/r ", "/r /service"],
    ["/r\t", "/r\t/service"],
    ["/r\\", "/r\\/"],
    ["/r \\", "/r \\/"],
    ["/ r/ x", "/ r/ x"]
  ])("for systemd keeps the spaces and the end of the folder %p", (folder, written) => {
    const unit = renderSystemd(parts[0], parts[1], folder, "tok", {})
    expect(unit).toContain(`\nWorkingDirectory=${written}\nRestart=`)
  })

  const definedOn = async (platform: NodeJS.Platform, folder: string, program: string) => {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!
    Object.defineProperty(process, "platform", { ...real, value: platform })
    try {
      return await messageOf(
        Effect.flatMap(newDefinition(folder, { program, arguments: [] }, "tok"), (d) => Effect.fail(d.metadata.manager))
      )
    } finally {
      Object.defineProperty(process, "platform", real)
    }
  }
  const BAD_FOLDER = "a data folder with a line break or a Unicode noncharacter in its path"
  const BAD_PROGRAM = "a program with a quote, backslash, control character or Unicode noncharacter in its path"

  test.each([
    ["/r\nx", "/p", BAD_FOLDER],
    ["/r\rx", "/p", BAD_FOLDER],
    ["/r\ufdd0", "/p", BAD_FOLDER],
    ["/r\u{1ffff}", "/p", BAD_FOLDER],
    ["/r", `/p"`, BAD_PROGRAM],
    ["/r", "/p'", BAD_PROGRAM],
    ["/r", "/p\\x", BAD_PROGRAM],
    ["/r", "/p\tx", BAD_PROGRAM],
    ["/r", "/p\x7f", BAD_PROGRAM],
    ["/r", "/p\ufdef", BAD_PROGRAM],
    ["/r", "/p\ufffe", BAD_PROGRAM],
    ["/r 'x", "/p'", `without a service: local-base --root '/r '\\''x' serve`]
  ])("for systemd isn't written for the folder %p and the program %p", async (folder, program, problem) =>
    expect(await definedOn("linux", folder, program)).toContain(problem)
  )

  test("is written where the path is no problem", async () => {
    expect(await definedOn("linux", "/r\x85\ufdcf\ufffd", "/p\x80\x9f\ufdf0")).toBe("systemd-user")
    expect(await definedOn("darwin", "/r", `/p"`)).toBe("launchd")
  })

  test.skipIf(process.platform !== "darwin")("for launchd is read back as what was asked", async () => {
    const plist = join(tempDir(), "agent.plist")
    fs.writeFileSync(plist, await ok(renderLaunchd(...parts)))
    const read = Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", plist]).stdout.toString()
    expect(JSON.parse(read)).toEqual({
      Label: "com.localbase.gateway.x",
      Program: PROGRAM,
      ProgramArguments: [PROGRAM, "--root", ROOT, "serve"],
      WorkingDirectory: ROOT,
      RunAtLoad: true,
      KeepAlive: true,
      ExitTimeOut: 15,
      Umask: 0o077,
      ProcessType: "Interactive",
      EnvironmentVariables: {
        LOCALBASE_SERVICE_ID: "com.localbase.gateway.x",
        LOCALBASE_SERVICE_TOKEN: "tok",
        ...parts[4]
      },
      StandardOutPath: "/dev/null",
      StandardErrorPath: `${ROOT}/logs/service-stderr.log`
    })
  })

  const defined = async (root: string) =>
    ok(newDefinition(root, { program: "/p", arguments: ["--root", root, "serve"] }, "tok"))

  test("is written with a manifest that says what the service runs", async () => {
    resetEnv({ OTEL_TRACES_SAMPLER: "always_on" })
    const { dir } = await newRoot()
    const d = await defined(dir)
    await ok(writeDefinition(d, dir))
    expect(d.contents).toContain("OTEL_TRACES_SAMPLER")
    expect(fs.readFileSync(d.metadata.definitionPath, "utf8")).toBe(d.contents)
    expect(readManifest(dir)).toEqual({ state: "valid", manifest: d.manifest })
    expect(installedInvocation(dir)).toEqual({ program: "/p", arguments: ["--root", dir, "serve"] })
    for (const file of [d.metadata.definitionPath, manifestPath(dir)])
      expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })

  test.each([
    ["/opt/homebrew/Cellar/local-base/0.2.0_1/bin/local-base", "/opt/homebrew/opt/local-base/bin/local-base"],
    ["/home/me/.local/bin/local-base", "/home/me/.local/bin/local-base"]
  ])("runs %s from %s, which an upgrade doesn't delete", (executable, program) =>
    expect(lastingPath(executable)).toBe(program)
  )

  test("for launchd isn't written when its log is a planted link", async () => {
    const root = tempDir()
    const d = await defined(root)
    const launchd = { ...d, metadata: { ...d.metadata, manager: "launchd" } }
    const log = join(root, "logs", "service-stderr.log")
    const victim = join(tempDir(), "victim")
    fs.writeFileSync(victim, "mine")
    fs.mkdirSync(dirname(log))
    fs.symlinkSync(victim, log)
    expect(await failure(writeDefinition(launchd, root))).toBeInstanceOf(UnsafeFileError)
    expect([fs.readFileSync(victim, "utf8"), fs.existsSync(d.metadata.definitionPath)]).toEqual(["mine", false])
    fs.rmSync(log)
    await ok(writeDefinition(launchd, root))
    expect(fs.statSync(log).mode & 0o777).toBe(0o600)
  })

  test.each<[string, object, string]>([
    ["whole", {}, "valid"],
    ["with a field in another case", { ServiceToken: "t", serviceToken: undefined }, "valid"],
    ["with a field nobody knows", { extra: 1 }, "invalid"],
    ["of another version", { version: 2 }, "invalid"],
    ["without its token", { serviceToken: "" }, "invalid"],
    ["without a program", { invocation: {} }, "invalid"]
  ])("has a manifest that, %s, is %s", async (_, change, state) => {
    const { dir } = await newRoot()
    await ok(writeDefinition(await defined(dir), dir))
    const manifest = JSON.parse(fs.readFileSync(manifestPath(dir), "utf8")) as object
    fs.writeFileSync(manifestPath(dir), JSON.stringify({ ...manifest, ...change }))
    expect(readManifest(dir).state).toBe(state as "valid")
  })

  test("that isn't there has no manifest and runs nothing", () => {
    expect([readManifest(tempDir()).state, installedInvocation(tempDir())]).toEqual(["missing", undefined])
  })
})

/** The system's manager with the service installed and not running, and every command it's asked to run. */
const stoppedManager = () => {
  const asked: Array<string> = []
  const answer = (command: string): CommandResult => {
    if (/ print gui\/\d+\/./.test(command)) return { code: 113, stdout: "", stderr: "Could not find service" }
    if (command.includes(" is-enabled ")) return { code: 1, stdout: "disabled\n", stderr: "" }
    if (command.includes(" show "))
      return { code: 0, stdout: "LoadState=not-found\nActiveState=inactive\nSubState=dead\nMainPID=0\n", stderr: "" }
    return { code: 0, stdout: "", stderr: "" }
  }
  const manager = new Manager((argv) =>
    Effect.sync(() => {
      asked.push(argv.join(" "))
      return answer(argv.join(" "))
    })
  )
  const changes = () => asked.filter((command) => !/ (print|print-disabled|show|is-enabled) /.test(command))
  return { manager, asked, changes }
}

const operations: Array<[string, (m: Manager, r: Root) => Effect.Effect<unknown, unknown>]> = [
  ["stop", (m, r) => m.stopWithin(r)],
  ["remove", (m, r) => m.remove(r)],
  ["start", (m, r) => m.start(r, false, false)],
  ["restart", (m, r) => m.start(r, true, false)]
]

describe.each(operations)("to %s", (name, operate) => {
  test("the service of the default root is refused in a test", async () => {
    const { manager, asked } = stoppedManager()
    const root = new Root(await ok(defaultRoot))
    expect(await messageOf(operate(manager, root))).toBe(
      `A test tried to manage the service on the default root ${root.dir}. Give it a scratch root.`
    )
    expect(asked).toEqual([])
  })

  test("a root that someone else's gateway holds is refused, and changes nothing", async () => {
    const { manager, changes } = stoppedManager()
    const { root } = await ownedRootAt("127.0.0.1", answerAsTheGateway)
    expect(await messageOf(operate(manager, root))).toBe(
      `Cannot ${name === "remove" ? "stop" : name} LocalBase for ${root.dir}: a foreground gateway owns the root. Stop it explicitly before managing the user service.`
    )
    expect(changes()).toEqual([])
  })
})

describe("removing a service", () => {
  const installed = async () => {
    const r = await newRoot()
    const m = await ok(metadataFor(r.dir))
    const manifest = manifestPath(r.dir)
    for (const file of [m.definitionPath, manifest]) {
      fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      fs.writeFileSync(file, "{}")
    }
    return { r, m, definition: m.definitionPath, manifest }
  }

  test("disables it, then takes its files, and asks nothing else", async () => {
    const { r, m, definition, manifest } = await installed()
    const { manager, changes } = stoppedManager()
    expect((await ok(manager.remove(r))).service.state).toBe("not_installed")
    expect(changes()).toEqual(
      m.manager === "launchd"
        ? [`${executable(m)} disable ${target(m)}`]
        : [`${executable(m)} --user disable ${m.unitName}`, `${executable(m)} --user daemon-reload`]
    )
    expect([definition, manifest].filter((file) => fs.existsSync(file))).toEqual([])
    await ok(manager.remove(r))
  })

  const LOGIN = "or the service may start again at the next login."
  const REPORT = "or LocalBase will still report a service here."
  test.skipIf(process.getuid?.() === 0).each<["definition" | "manifest", string, string]>([
    ["definition", "its definition, ", LOGIN],
    ["manifest", "", REPORT]
  ])("says when its %s stays", async (which, name, consequence) => {
    const { r, ...files } = await installed()
    const file = files[which]
    fs.chmodSync(dirname(file), 0o500)
    undo.add(() => fs.chmodSync(dirname(file), 0o700))
    expect(await messageOf(stoppedManager().manager.remove(r))).toBe(
      `Stopped the LocalBase service, but could not remove ${name}${file}: permission denied. Remove that file by hand, ${consequence}`
    )
    expect([files.definition, files.manifest].map((f) => fs.existsSync(f))).toEqual([which === "definition", true])
  })

  test("takes an empty directory in the definition's place, but not a full one", async () => {
    const { r, definition } = await installed()
    const { manager } = stoppedManager()
    fs.rmSync(definition)
    fs.mkdirSync(definition)
    await ok(manager.remove(r))
    expect(fs.existsSync(definition)).toBe(false)
    fs.mkdirSync(join(definition, "inside"), { recursive: true })
    expect(await messageOf(manager.remove(r))).toContain(`${definition}: directory not empty. `)
  })
})

describe("a stop that the system's manager doesn't answer", () => {
  const TIMED_OUT = "launchctl didn't answer within 45 seconds. This computer may be very busy."
  /** launchd with the service running, until it's asked for the step that fails. */
  const busy = (fails: string, after: "running" | "gone" | "silent", onFail = () => {}) => {
    let failed = false
    return new Manager((argv) =>
      Effect.suspend(() => {
        const command = argv.join(" ")
        const timeout = Effect.fail(new ServiceError({ message: TIMED_OUT }))
        if (failed && after === "silent") return timeout
        if (command.includes(fails) && !failed) {
          failed = true
          onFail()
          return timeout
        }
        const gone = failed && after === "gone"
        if (/ print gui\/\d+\/./.test(command))
          return Effect.succeed({
            code: gone ? 113 : 0,
            stdout: "x = {\n\tstate = running\n\tpid = 4242\n}\n",
            stderr: ""
          })
        return Effect.succeed({ code: 0, stdout: "", stderr: "" })
      })
    )
  }

  test.skipIf(process.platform !== "darwin").each([
    ["bootout", "running", "The service is still running. Try again."],
    ["print", "running", "The service is still running. Try again."],
    ["bootout", "gone", "The service has stopped, but isn't disabled, so it may start again at the next login."],
    ["bootout", "silent", "Whether the service still runs isn't known. To see: local-base status"]
  ] as const)("at %s, says what became of the service: %s", async (step, after, said) => {
    expect(await messageOf(busy(step, after).stopWithin(await newRoot()))).toStartWith(`${TIMED_OUT} ${said}`)
  })

  test.skipIf(process.platform !== "darwin")("isn't called a stop while the gateway still runs", async () => {
    const r = await newRoot()
    const unloaded = busy("bootout", "gone", () => writeOwner(r, "127.0.0.1", 1))
    expect(await messageOf(unloaded.stopWithin(r))).toBe(
      `${TIMED_OUT} The service is unloaded, but its gateway (process ${process.pid}) is still running. It may be finishing: look again with local-base status`
    )
  })

  test.skipIf(!fs.existsSync(SYSTEMD))("is reported as that, not as a missing systemd", async () => {
    const problem = "systemctl didn't answer within 45 seconds."
    const silent = new Manager(() => Effect.fail(new ServiceError({ message: problem })))
    expect(await messageOf(silent.stopWithin(await newRoot()))).toStartWith(problem)
  })

  test("is given longer than the service's own definition gives the gateway to stop", async () => {
    const { dir } = await newRoot()
    const d = await ok(newDefinition(dir, { program: "/p", arguments: [] }, "token"))
    const seconds = Number(/(?:ExitTimeOut<\/key><integer>|TimeoutStopSec=)(\d+)/.exec(d.contents)?.[1])
    expect(MANAGER_TIMEOUT_MS / 1000).toBeGreaterThanOrEqual(2 * seconds)
  })
})

describe("waiting for a stop", () => {
  const listeningFor = (times: number) => {
    let asked = 0
    return () => Effect.sync(() => asked++ < times)
  }

  test.each([
    ["nothing listens", 0, 1000, undefined],
    ["the backends stop listening", 3, 5000, undefined],
    ["a backend stays", Infinity, 300, "something still listens on backend port 9000, 9002"]
  ])("when %s", async (_, times, limit, problem) => {
    expect(await messageOf(waitStopped(await newRoot(), [9000, 9002], listeningFor(times), limit))).toBe(problem)
  })

  test("when the gateway stays", async () => {
    const r = await newRoot()
    await ok(lockAs(r, "127.0.0.1", 25160, "", ""))
    expect(await messageOf(waitStopped(r, [], listeningFor(0), 300))).toBe("the gateway did not stop")
  })
})

describe("the gateway recorded on a root", () => {
  test("is active once it proves itself, and shown with its health", async () => {
    const { root } = await ownedRootAt("127.0.0.1", answerAsTheGateway)
    expect(await ok(verifiedOwnerState(root))).toMatchObject({ state: "active", detail: "" })
    expect(await ok(stoppedManager().manager.inspect(root, false))).toMatchObject({
      service: { state: "foreground", pid: process.pid, baseUrl: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/) },
      gateway: { state: "ready", health: { status: "ok" } }
    })
  })

  test("is unknown when something else answers", async () => {
    const { root } = await ownedRootAt("127.0.0.1", () => Response.json({ instanceId: "someone-else" }))
    expect(await ok(verifiedOwnerState(root))).toMatchObject({
      state: "unknown",
      detail: "gateway process is present but did not prove its instance identity"
    })
  })

  test("can't send its token elsewhere by a redirect", async () => {
    const elsewhere: Array<string> = []
    const other = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        elsewhere.push(describeRequest(req))
        return answerAsTheGateway(req)
      }
    })
    undo.add(() => other.stop(true))
    const { root, owner } = await ownedRootAt("127.0.0.1", (req) =>
      Response.redirect(`http://127.0.0.1:${other.port}${new URL(req.url).pathname}`, 307)
    )
    expect((await ok(verifiedOwnerState(root))).state).toBe("unknown")
    expect(await ok(readHealth(owner))).toBeUndefined()
    expect(await ok(answersReady(`http://127.0.0.1:${owner.port}/health`))).toBe(false)
    expect(elsewhere).toEqual([])
  })

  const host = nonLoopbackIPv4()
  test.skipIf(host === "")("is asked directly, never through a proxy", async () => {
    const { root } = await ownedRootAt(host, (req) =>
      new URL(req.url).pathname === "/through-the-client" ? Response.json({}) : answerAsTheGateway(req)
    )
    const proxy = recordingProxy()
    const probe = Bun.spawn(["bun", join(import.meta.dir, "probe.ts"), root.dir], {
      env: { ...process.env, ...env, HTTP_PROXY: proxy.url, http_proxy: proxy.url, NO_PROXY: "", no_proxy: "" },
      stdout: "pipe"
    })
    const result = /^RESULT (.*)$/m.exec(await new Response(probe.stdout).text())?.[1]
    expect(JSON.parse(result ?? "null")).toEqual({
      state: "active",
      detail: "",
      health: true,
      ready: true,
      called: 200
    })
    expect(proxy.seen).toEqual([])
  })
})
