// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/root: default_root_test.go, init_licenses_test.go, lease_reads_test.go, lock_release_test.go,
// options_test.go, permissions_test.go, restore_running_test.go, restore_test.go, synced_write_test.go
import { beforeEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import * as lease from "../../src/lease/lease.ts"
import { chmodDirectory, currentUid, etc, ownerOf, type Options } from "../../src/root/files.ts"
import * as R from "../../src/root/root.ts"
import { fullSync } from "../../src/safefile/safefile.ts"
import {
  cleanUpAfterAll,
  errnoError,
  fail,
  failure,
  mode,
  ok,
  resetEnv,
  result,
  runAsync,
  statMode,
  tempDir,
  tempDirRaw,
  testEnv
} from "./helpers.ts"

cleanUpAfterAll()
beforeEach(() => resetEnv())

describe("default root", () => {
  // However the path is spelled, the answer has to be the same.
  test("isDefault", () => {
    const home = tempDir()
    resetEnv({ HOME: home, LOCALBASE_ROOT: join(home, "chosen") })
    const def = join(home, ".local", "share", "local-base")
    fs.mkdirSync(def, { recursive: true, mode: 0o700 })
    const link = join(home, "link")
    fs.symlinkSync(def, link)
    const cases: Array<[string, boolean]> = [
      [def, true],
      [def + "/", true],
      [join(def, "..") + "/../share/local-base", true],
      [`${def}/../local-base`, true],
      [link, true],
      [join(home, "chosen"), false], // what LOCALBASE_ROOT names isn't the default
      [join(def, "inner"), false],
      [dirname(def), false],
      ["/", false],
      ["", false]
    ]
    for (const [path, want] of cases) expect([path, ok(R.isDefault(path))]).toEqual([path, want])
    const note = " This is the default root, the one your installed LocalBase uses."
    expect(ok(R.defaultRootNote(def))).toBe(note)
    expect(ok(R.defaultRootNote(join(home, "chosen")))).toBe("")
  })

  // With no home to go by there's no default root, so nothing can be it.
  test("isDefault with no home", () => {
    resetEnv({ HOME: "" })
    expect(ok(R.isDefault("/"))).toBe(false)
    expect(ok(R.isDefault("/.local/share/local-base"))).toBe(false)
  })

  test("resolve: the flag, then LOCALBASE_ROOT, then the default", () => {
    const home = tempDir()
    resetEnv({ HOME: home, LOCALBASE_ROOT: "/env/root" })
    expect(ok(R.resolve("/flag/root"))).toBe("/flag/root")
    expect(ok(R.resolve(""))).toBe("/env/root")
    resetEnv({ HOME: home })
    expect(ok(R.resolve(""))).toBe(join(home, ".local", "share", "local-base"))
  })

  test("canonical keeps names as spelled and resolves links", () => {
    const base = tempDir()
    fs.mkdirSync(join(base, "Real"))
    fs.symlinkSync(join(base, "Real"), join(base, "link"))
    expect(ok(R.canonical(join(base, "link", "missing", "deeper")))).toBe(join(base, "Real", "missing", "deeper"))
    expect(ok(R.canonical(`${base}/./Real/../Real/`))).toBe(join(base, "Real"))
    // A relative link, and one through ..
    fs.symlinkSync("Real", join(base, "rel"))
    expect(ok(R.canonical(join(base, "rel")))).toBe(join(base, "Real"))
    if (process.platform === "darwin") {
      // realpath(3) would answer /private/...; Go keeps the spelling of each name it was given.
      const upper = join(base, "REAL")
      expect(ok(R.canonical(upper))).toBe(upper)
    }
    expect(fail(R.canonical("relative")).message).toBe(`root "relative" must be an absolute path`)
    expect(fail(R.canonical("/a\nb")).message).toBe("root must not contain NUL or line breaks")
    fs.writeFileSync(join(base, "file"), "")
    expect(fail(R.canonical(join(base, "file", "x")))._tag).toBe("FileSystemError")
  })
})

// A root the v0.1.0 installer left, with only licenses/ in it, can be initialized and keeps them.
// Anything else in the directory is still refused.
test("init tolerates only licenses", () => {
  const dir = tempDirRaw()
  const license = join(dir, "licenses", "LICENSE")
  fs.mkdirSync(dirname(license), { recursive: true, mode: 0o755 })
  fs.writeFileSync(license, "terms", { mode: 0o644 })
  const r = ok(R.init(dir))
  ok(R.open(r.dir))
  expect(fs.readFileSync(license, "utf8")).toBe("terms")
  expect(ok(R.init(dir)).dir).toBe(r.dir)

  const refused: Record<string, (d: string) => void> = {
    "another file beside it": (d) => {
      fs.mkdirSync(join(d, "licenses"), 0o755)
      fs.writeFileSync(join(d, "notes.txt"), "", { mode: 0o644 })
    },
    "another directory": (d) => fs.mkdirSync(join(d, "photos"), 0o755),
    "a file called licenses": (d) => fs.writeFileSync(join(d, "licenses"), "", { mode: 0o644 }),
    "a link called licenses": (d) => fs.symlinkSync(tempDirRaw(), join(d, "licenses"))
  }
  for (const [name, plant] of Object.entries(refused)) {
    const d = tempDirRaw()
    plant(d)
    expect([name, failure(R.init(d))?.message ?? ""]).toEqual([name, expect.stringContaining("nonempty")])
  }
})

test("init refuses / and the home directory", () => {
  const home = tempDir()
  resetEnv({ HOME: home })
  expect(fail(R.init("/")).message).toBe("Refusing LocalBase operation for protected directory: /.")
  expect(fail(R.init(home)).message).toBe(`Refusing LocalBase operation for protected directory: ${home}.`)
})

test("a marker is shared with Go: its shape, and a copied root is refused", () => {
  const dir = join(tempDir(), "root")
  const r = ok(R.init(dir))
  const raw = fs.readFileSync(join(r.dir, R.MARKER_NAME), "utf8")
  // The marker as written, read as plain JSON: the file is the boundary.
  const m = JSON.parse(raw) as Record<string, unknown>
  expect(Object.keys(m)).toEqual(["version", "root", "rootHash", "identity"])
  expect(m.version).toBe(1)
  expect(m.root).toBe(r.dir)
  expect(m.rootHash).toBe(R.hash(r.dir))
  expect(mode(join(r.dir, R.MARKER_NAME))).toBe(0o600)

  const copy = join(tempDir(), "copy")
  fs.cpSync(r.dir, copy, { recursive: true })
  expect(fail(R.open(copy)).message).toBe(
    `root marker in ${copy} belongs to "${r.dir}"; refusing to use a copied or moved root`
  )
  fs.writeFileSync(join(copy, R.MARKER_NAME), JSON.stringify({ ...m, extra: 1 }), { mode: 0o600 })
  expect(fail(R.open(copy)).message).toBe(`invalid root marker in ${copy}: json: unknown field "extra"`)
  // encoding/json's type errors, word for word (checked against Go 1.26).
  const typeErrors: ReadonlyArray<readonly [string, string]> = [
    [`{"version":"1"}`, "cannot unmarshal string into Go struct field marker.version of type int"],
    [`{"version":true}`, "cannot unmarshal bool into Go struct field marker.version of type int"],
    [`{"version":[1]}`, "cannot unmarshal array into Go struct field marker.version of type int"],
    [`{"version":{}}`, "cannot unmarshal object into Go struct field marker.version of type int"],
    [`{"version":1.5}`, "cannot unmarshal number 1.5 into Go struct field marker.version of type int"],
    [`{"version":1.0}`, "cannot unmarshal number 1.0 into Go struct field marker.version of type int"],
    [`{"version":1e2}`, "cannot unmarshal number 1e2 into Go struct field marker.version of type int"],
    [
      `{"version":9223372036854775808}`,
      "cannot unmarshal number 9223372036854775808 into Go struct field marker.version of type int"
    ],
    [`{"root":1.5}`, "cannot unmarshal number into Go struct field marker.root of type string"],
    [`{"version":"1","zz":1}`, "cannot unmarshal string into Go struct field marker.version of type int"],
    [`{"zz":1,"version":"1"}`, 'unknown field "zz"'],
    [`"x"`, "cannot unmarshal string into Go value of type root.marker"],
    [`[1]`, "cannot unmarshal array into Go value of type root.marker"],
    [`true`, "cannot unmarshal bool into Go value of type root.marker"],
    [`3`, "cannot unmarshal number into Go value of type root.marker"]
  ]
  for (const [text, want] of typeErrors) {
    fs.writeFileSync(join(copy, R.MARKER_NAME), text, { mode: 0o600 })
    expect(fail(R.open(copy)).message).toBe(`invalid root marker in ${copy}: json: ${want}`)
  }
  expect(fail(R.open(tempDir())).message).toContain("is not an initialized LocalBase root; run `local-base init`")
})

test("a root's paths", () => {
  const r = new R.Root("/r")
  expect([r.db, r.catalogDir, r.logsDir, r.voicesDir, r.runtimesDir, r.modelsDir("llm")]).toEqual([
    "/r/local-base.db",
    "/r/catalog.d",
    "/r/logs",
    "/r/voices",
    "/r/bin/runtimes",
    "/r/models/llm"
  ])
})

describe("how root reads the operation lease", () => {
  // A lease on disk in the format the Go and TS CLIs share. A raw body that isn't a record stands
  // for one that can't be read.
  const writeLease = (canonicalRoot: string, pid: number, operation: string, raw = "") => {
    const lock = join(testEnv.XDG_RUNTIME_DIR ?? "", "local-base", `${R.hash(canonicalRoot)}.operation.lock`)
    fs.mkdirSync(lock, { recursive: true, mode: 0o700 })
    const body =
      raw !== ""
        ? raw
        : JSON.stringify({
            version: 1,
            operationId: "0e1f6f2c-0000-4000-8000-000000000001",
            operation,
            root: canonicalRoot,
            rootHash: R.hash(canonicalRoot),
            pid,
            startedAt: "2026-11-07T00:00:00.000Z"
          })
    fs.writeFileSync(join(lock, "owner.json"), body, { mode: 0o600 })
  }
  const deadPID = () => Bun.spawnSync(["true"]).pid
  const live: Array<ReturnType<typeof Bun.spawn>> = []
  const livePID = () => {
    const p = Bun.spawn(["sleep", "60"])
    live.push(p)
    return p.pid
  }

  const cases: Array<[string, (dir: string) => void, boolean, boolean]> = [
    ["no lease", () => {}, false, false],
    ["a stale restore", (d) => writeLease(d, deadPID(), "restore"), false, false],
    ["another process's restore", (d) => writeLease(d, livePID(), "restore"), true, true],
    ["another process's other operation", (d) => writeLease(d, livePID(), "configure"), false, true],
    ["this process's restore", (d) => writeLease(d, process.pid, "restore"), true, false],
    ["a record that can't be read", (d) => writeLease(d, 0, "", "{ not json"), false, true]
  ]
  test.each(cases)("%s", (_name, plant, running, inUse) => {
    try {
      const dir = tempDir()
      plant(dir)
      expect(ok(R.restoreRunning(dir))).toBe(running)
      expect(ok(R.inUse(dir))).toBe(inUse)
    } finally {
      for (const p of live.splice(0)) p.kill()
    }
  })
})

describe("gateway lock", () => {
  const lockDir = (r: R.Root) => join(r.dir, "runtime", "gateway.lock")
  const lockOwner = (r: R.Root): R.Owner | undefined => {
    try {
      // The record as written, unchanged (the tests look at which keys are on disk): the file is the boundary.
      return JSON.parse(fs.readFileSync(join(lockDir(r), "owner.json"), "utf8")) as R.Owner
    } catch {
      return undefined
    }
  }

  // A gateway's release takes away only its own lock.
  test("a lock taken over survives the first owner's release", () => {
    const r = ok(R.init(join(tempDirRaw(), "root")))
    const releaseFirst = ok(R.lockAs(r, "127.0.0.1", 28390, "", ""))
    fs.writeFileSync(join(lockDir(r), "owner.json"), "{ not json", { mode: 0o600 })
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(lockDir(r), old, old)
    const releaseSecond = ok(R.lockAs(r, "127.0.0.1", 28391, "", ""))
    const second = lockOwner(r)
    expect(second?.port).toBe(28391)

    ok(releaseFirst)
    expect(lockOwner(r)?.instanceToken).toBe(second?.instanceToken ?? "missing")
    expect(R.ownerState(r).state).toBe("active")

    ok(releaseSecond)
    expect(fs.existsSync(lockDir(r))).toBe(false)
  })

  // A lock whose owner record can't be read isn't proven to be this gateway's, so its release leaves it.
  test("a release leaves a lock it can't prove is its own", () => {
    const r = ok(R.init(join(tempDirRaw(), "root")))
    const release = ok(R.lockAs(r, "127.0.0.1", 28393, "", ""))
    fs.writeFileSync(join(lockDir(r), "owner.json"), "{ not json", { mode: 0o600 })
    ok(release)
    expect(fs.existsSync(lockDir(r))).toBe(true)
  })

  test("a release removes its own lock", () => {
    const r = ok(R.init(join(tempDirRaw(), "root")))
    const release = ok(R.lockAs(r, "127.0.0.1", 28392, "", ""))
    ok(release)
    expect(R.ownerState(r).state).toBe("missing")
  })

  test("a live owner refuses a second gateway; a young unreadable lock is starting; a dead one is cleared", () => {
    const r = ok(R.init(join(tempDirRaw(), "root")))
    const release = ok(R.lockAs(r, "0.0.0.0", 28394, "svc", "tok"))
    const owner = lockOwner(r)
    expect(owner?.serviceId).toBe("svc")
    expect(r.instance?.instanceToken).toBe(owner?.instanceToken ?? "missing")
    expect(fail(R.lock(r, "127.0.0.1", 1)).message).toBe(
      `another LocalBase gateway (pid ${process.pid}) is serving ${r.dir}`
    )
    fs.writeFileSync(join(lockDir(r), "owner.json"), "{ not json", { mode: 0o600 })
    expect(fail(R.lock(r, "127.0.0.1", 1)).message).toBe(`another LocalBase gateway is starting on ${r.dir}`)
    expect(R.ownerState(r).state).toBe("invalid")
    fs.rmSync(join(lockDir(r), "owner.json"))
    expect(R.ownerState(r).state).toBe("unknown")
    ok(release) // not provably its own any more: left
    expect(fs.existsSync(lockDir(r))).toBe(true)
    fs.rmSync(lockDir(r), { recursive: true })

    // Only one of a service's id and token: neither is recorded.
    const r2 = ok(R.lockAs(r, "127.0.0.1", 2, "svc", ""))
    expect(Object.keys(lockOwner(r) ?? {})).not.toContain("serviceId")
    ok(r2)

    // A dead owner's lock is stale, cleared, and taken over.
    fs.mkdirSync(lockDir(r), 0o700)
    fs.writeFileSync(
      join(lockDir(r), "owner.json"),
      JSON.stringify({ version: 2, root: r.dir, pid: Bun.spawnSync(["true"]).pid, host: "::1", port: 9 })
    )
    const state = R.ownerState(r)
    expect(state.state).toBe("stale")
    expect(state.owner === undefined ? "" : R.healthURL(state.owner)).toBe("http://[::1]:9/health")
    ok(R.clearStale(r))
    expect(R.ownerState(r).state).toBe("missing")
  })

  test("healthURL maps wildcard hosts to loopback", () => {
    const at = (host: string) => R.healthURL({ host, port: 1 })
    expect([at("0.0.0.0"), at("::"), at("[::]"), at("fe80::1"), at("127.0.0.1"), at("[::1]")]).toEqual([
      "http://127.0.0.1:1/health",
      "http://[::1]:1/health",
      "http://[::1]:1/health",
      "http://[fe80::1]:1/health",
      "http://127.0.0.1:1/health",
      "http://[::1]:1/health"
    ])
  })
})

// options' zero value is how the module runs. A set hook is used.
test("the options' zero value is production", () => {
  const o: Options = {}
  expect(currentUid(o)).toBe(process.getuid?.() ?? -1)
  expect(ownerOf(o, "/x", 7)).toBe(7)
  expect(etc(o.passwd, "/etc/passwd")).toBe("/etc/passwd")
  expect(etc(o.nsswitch, "/etc/nsswitch.conf")).toBe("/etc/nsswitch.conf")
  const dir = join(tempDirRaw(), "d")
  fs.mkdirSync(dir, 0o755)
  chmodDirectory(o, dir, 0o700)
  expect(statMode(dir)).toBe(0o700)
  const set: Options = {
    uid: () => 4,
    owner: () => 5,
    passwd: "/p",
    chmod: () => {
      throw errnoError("EPERM")
    }
  }
  expect(currentUid(set)).toBe(4)
  expect(ownerOf(set, "/x", 7)).toBe(5)
  expect(etc(set.passwd, "/etc/passwd")).toBe("/p")
  expect(() => chmodDirectory(set, dir, 0o700)).toThrow("EPERM")
})

describe("tightenPermissions", () => {
  test("makes a root private", () => {
    const dir = tempDirRaw()
    const write = (rel: string, m: number) => {
      const p = join(dir, rel)
      fs.mkdirSync(dirname(p), { recursive: true, mode: 0o755 })
      fs.writeFileSync(p, "x", { mode: m })
      fs.chmodSync(p, m)
      return p
    }
    fs.chmodSync(dir, 0o755)
    const loose = [
      "local-base.db",
      "local-base.db-wal",
      "local-base.db-shm",
      "local-base.db.bak-1",
      "ui-access.json",
      ".localbase-root.json",
      "runs/run_1.json",
      "logs/events.jsonl",
      "logs/events.1.jsonl",
      "logs/service-stderr.log",
      "runtime/ui-csrf.key",
      "auth-profiles.json"
    ]
    const paths = loose.map((rel) => write(rel, 0o644))
    const tool = write("cache/tool", 0o755)
    const model = write("models/llm/weights.gguf", 0o644)
    const binary = write("bin/runtimes/llama-server", 0o755)
    const secret = join(tempDirRaw(), "elsewhere")
    fs.writeFileSync(secret, "x", { mode: 0o644 })
    fs.chmodSync(secret, 0o644)
    fs.symlinkSync(secret, join(dir, "link"))

    const failures: Array<string> = []
    const failed = (p: string, e: unknown) => failures.push(`${p}: ${String(e)}`)
    expect(R.tightenPermissions(dir, failed)).toBeGreaterThan(0)
    for (const p of paths) expect([p, mode(p)]).toEqual([p, 0o600])
    expect(mode(tool)).toBe(0o700)
    for (const d of [dir, join(dir, "runs"), join(dir, "logs"), join(dir, "runtime")])
      expect([d, mode(d)]).toEqual([d, 0o700])
    expect(mode(model)).toBe(0o644)
    expect(mode(binary)).toBe(0o755)
    expect(mode(secret)).toBe(0o644)
    expect(R.tightenPermissions(dir, failed)).toBe(0)
    expect(failures).toEqual([])
  })

  // A path it cannot read is reported, and the rest still happens.
  test("never fails", () => {
    let failures = 0
    R.tightenPermissions(join(tempDirRaw(), "missing"), () => failures++)
    expect(failures).toBe(1)
  })
})

// A restore that's really running is named as such, with the root quoted, and no control character
// reaches the terminal.
describe("a running restore names its root safely", () => {
  test.each([
    ["a plain path", "plain", "plain"],
    ["an escape in it", "erase\x1b[2K", "erase\\x1b[2K"],
    ["another of its letters", "café", "café"]
  ])("%s", async (_name, name, shown) => {
    const base = tempDir()
    resetEnv({ HOME: base, LOCALBASE_ROOT: "" })
    const dir = join(base, name)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(join(dir, R.RESTORE_JOURNAL_NAME), "{}", { mode: 0o600 })
    const held = await runAsync(lease.acquireOperation(dir, "restore"))
    try {
      const got = fail(R.unfinishedRestore(dir))
      expect(got.message).toBe(
        `A restore is running on '${join(base, shown)}'. Wait for it to finish, then run this again.`
      )
      expect(got.message).not.toContain("\x1b")
    } finally {
      await runAsync(held.release)
    }
  })

  test("on the default root, the note says so", async () => {
    const home = tempDir()
    resetEnv({ HOME: home })
    const dir = join(home, ".local", "share", "local-base")
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(join(dir, R.RESTORE_JOURNAL_NAME), "{}", { mode: 0o600 })
    const held = await runAsync(lease.acquireOperation(dir, "restore"))
    try {
      expect(fail(R.unfinishedRestore(dir)).message).toBe(
        `A restore is running on '${dir}'. This is the default root, the one your installed LocalBase uses. Wait for it to finish, then run this again.`
      )
    } finally {
      await runAsync(held.release)
    }
  })
})

test("an unfinished restore refuses every open", () => {
  const r = ok(R.init(join(tempDirRaw(), "root")))
  ok(R.open(r.dir))
  const journal = join(r.dir, R.RESTORE_JOURNAL_NAME)
  fs.writeFileSync(journal, "{}", { mode: 0o600 })
  const err = fail(R.open(r.dir))
  expect(err).toBeInstanceOf(R.UnsafeRootError)
  expect(err.message).toBe(
    `Refusing to use ${journal}: a restore did not finish. Run: local-base --root '${r.dir}' restore --undo`
  )
  expect(failure(R.init(r.dir))?.message).toContain("a restore did not finish")
  ok(R.openForUndo(r.dir))
  // Someone else's journal gets the trust refusal, even through the entry that skips the check.
  fs.chmodSync(journal, 0o666)
  for (const open of [R.open, R.openForUndo]) expect(failure(open(r.dir))?.message).toContain(R.OTHERS_CAN_WRITE)
})

// The root's marker is synced before it gets its name, and a failed sync is a failed init.
test("the marker is synced before its name", () => {
  const dir = join(tempDirRaw(), "root")
  const synced: Array<string> = []
  const sync = (fd: number, path: string) => {
    synced.push(path)
    let current = ""
    try {
      current = fs.readFileSync(join(dirname(path), R.MARKER_NAME), "utf8")
    } catch {
      // not there yet
    }
    expect(current).not.toContain(`"identity"`)
    fullSync(fd)
  }
  ok(R.initWith(dir, { sync }))
  expect(synced.length).toBe(1)
  expect(synced[0]?.endsWith(`/${R.MARKER_NAME}.tmp`)).toBe(true)

  const failing = join(tempDirRaw(), "root")
  const err = failure(
    R.initWith(failing, {
      sync: () => {
        throw new Error("planted sync failure")
      }
    })
  )
  expect(err?.message).toContain("planted sync failure")
  expect(fs.existsSync(join(failing, R.MARKER_NAME))).toBe(false)
  expect(result(R.open(failing))._tag).toBe("Failure")
})
