// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which directory is the root, what makes one, and who holds it. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import * as lease from "../../src/lease/lease.ts"
import * as R from "../../src/root/root.ts"
import { fullSync } from "../../src/safefile/safefile.ts"
import {
  cleanUpAfterAll,
  fail,
  failure,
  mode,
  newRoot,
  ok,
  plant,
  resetEnv,
  run,
  tempDir,
  tempRoot,
  testEnv
} from "./helpers.ts"

cleanUpAfterAll()
beforeEach(() => resetEnv())

const DEFAULT = ".local/share/local-base"
const home = () => testEnv["HOME"] ?? ""

describe("the default root", () => {
  test.each([
    [DEFAULT, true],
    [`${DEFAULT}/`, true],
    [`${DEFAULT}/../../share/local-base`, true],
    ["link", true],
    ["chosen", false],
    [`${DEFAULT}/inner`, false],
    [".local/share", false]
  ])("is known by any spelling of it: %s is %p", (path, want) => {
    resetEnv({ LOCALBASE_ROOT: join(home(), "chosen") })
    fs.mkdirSync(join(home(), DEFAULT), { recursive: true })
    fs.symlinkSync(join(home(), DEFAULT), join(home(), "link"))
    expect(ok(R.isDefault(`${home()}/${path}`))).toBe(want)
    expect(ok(R.defaultRootNote(`${home()}/${path}`))).toContain(want ? "This is the default root" : "")
  })

  test("is nowhere without a home", () => {
    resetEnv({ HOME: "" })
    expect(["/", `/${DEFAULT}`].map((path) => ok(R.isDefault(path)))).toEqual([false, false])
  })

  test("gives way to LOCALBASE_ROOT, and that to a flag", () => {
    const chosen = [ok(R.resolve(""))]
    Object.assign(testEnv, { LOCALBASE_ROOT: "/env/root" })
    chosen.push(ok(R.resolve("")), ok(R.resolve("/flag/root")))
    expect(chosen).toEqual([join(home(), DEFAULT), "/env/root", "/flag/root"])
  })
})

describe("the canonical path", () => {
  const base = tempDir()
  fs.mkdirSync(join(base, "Real"))
  fs.symlinkSync(join(base, "Real"), join(base, "link"))
  fs.symlinkSync("Real", join(base, "relative-link"))
  fs.writeFileSync(join(base, "file"), "")

  test.each([
    ["link/missing/deeper", "Real/missing/deeper"],
    ["./Real/../Real/", "Real"],
    ["relative-link", "Real"],
    ...(process.platform === "darwin" ? [["REAL", "REAL"]] : [])
  ])("of %s is %s", (path, want) => {
    expect(ok(R.canonical(`${base}/${path}`))).toBe(join(base, want))
  })

  test.each([
    ["relative", `root "relative" must be an absolute path`],
    ["/a\nb", "root must not contain NUL or line breaks"],
    [join(base, "file", "x"), "ENOTDIR"]
  ])("of %p isn't one", (path, says) => {
    expect(fail(R.canonical(path)).message).toContain(says)
  })
})

describe("making a root", () => {
  const nonempty = "Refusing to initialize nonempty LocalBase root"
  test.each<[string, (dir: string) => void, string | undefined]>([
    ["nothing", () => {}, undefined],
    ["the licenses an installer left", (d) => void plant(join(d, "licenses", "LICENSE"), 0o644), undefined],
    ["a file beside them", (d) => [plant(join(d, "licenses", "LICENSE")), plant(join(d, "notes.txt"))], nonempty],
    ["another directory", (d) => fs.mkdirSync(join(d, "photos")), nonempty],
    ["a file called licenses", (d) => void plant(join(d, "licenses")), nonempty],
    ["a link called licenses", (d) => fs.symlinkSync(tempDir(), join(d, "licenses")), nonempty]
  ])("in a directory with %s", (_, fill, refusal) => {
    const dir = tempDir()
    fill(dir)
    const before = fs.readdirSync(dir)
    if (refusal !== undefined) return expect(fail(R.init(dir)).message).toContain(refusal)
    expect(ok(R.init(dir)).dir).toBe(dir)
    expect([ok(R.open(dir)).dir, ok(R.init(dir)).dir]).toEqual([dir, dir])
    expect(fs.readdirSync(dir).sort()).toEqual([R.MARKER_NAME, ...before].sort())
  })

  test("never in / or the home directory", () => {
    for (const dir of ["/", home()])
      expect(fail(R.init(dir)).message).toBe(`Refusing LocalBase operation for protected directory: ${dir}.`)
  })

  test("syncs the marker before it gets its name, and fails when it can't", () => {
    const dir = tempRoot()
    const synced: Array<string> = []
    const sync = (fd: number, path: string) => {
      synced.push(path)
      expect(fs.existsSync(join(dir, R.MARKER_NAME))).toBe(false)
      fullSync(fd)
    }
    ok(R.initWith(dir, { sync }))
    expect(synced.length).toBe(1)

    const failing = tempRoot()
    const broken = () => {
      throw new Error("PLANTED")
    }
    expect(failure(R.initWith(failing, { sync: broken }))?.message).toContain("PLANTED")
    expect(fs.existsSync(join(failing, R.MARKER_NAME))).toBe(false)
  })
})

describe("the marker of a root", () => {
  test("is private, and says whose it is", () => {
    const dir = newRoot()
    const marker = join(dir, R.MARKER_NAME)
    expect(JSON.parse(fs.readFileSync(marker, "utf8"))).toEqual({
      version: 1,
      root: dir,
      rootHash: R.hash(dir),
      identity: expect.any(String)
    })
    expect(mode(marker)).toBe(0o600)
  })

  test.each<[string, (marker: string) => string, string]>([
    ["copied from another root", (m) => m, "refusing to use a copied or moved root"],
    ["with a field nobody knows", (m) => m.replace("{", `{"extra":1,`), "extra: unknown field"],
    ["with a wrong version", () => `{"version":"1"}`, "version"],
    ["with a fraction for a version", () => `{"version":1.5}`, "version"],
    ["with a wrong root", () => `{"root":1}`, "root"],
    ["that's a list", () => "[1]", "Expected"],
    ["that isn't JSON", () => "{ not json", "JSON"]
  ])("%s is refused", (_, edit, says) => {
    const dir = tempDir()
    plant(join(dir, R.MARKER_NAME), 0o600, edit(fs.readFileSync(join(newRoot(), R.MARKER_NAME), "utf8")))
    expect(fail(R.open(dir)).message).toContain(says)
  })
})

test("a directory that isn't a root is refused, and left as it was", () => {
  const dir = tempDir()
  fs.chmodSync(dir, 0o755)
  expect(fail(R.open(dir)).message).toContain("is not an initialized LocalBase root; run `local-base init`")
  expect(mode(dir)).toBe(0o755)
})

const deadPID = () => Bun.spawnSync(["true"]).pid

describe("a root whose operation lease is held by", () => {
  const live: Array<Bun.Subprocess> = []
  afterEach(() => live.splice(0).forEach((p) => p.kill()))
  const livePID = () => {
    const p = Bun.spawn(["sleep", "60"])
    live.push(p)
    return p.pid
  }
  const record = (root: string, pid: number, operation: string) =>
    JSON.stringify({
      version: 1,
      operationId: "0e1f6f2c-0000-4000-8000-000000000001",
      operation,
      root,
      rootHash: R.hash(root),
      pid,
      startedAt: "2026-11-07T00:00:00.000Z"
    })

  test.each<[string, ((root: string) => string) | undefined, { restoring: boolean; inUse: boolean }]>([
    ["nobody", undefined, { restoring: false, inUse: false }],
    ["a restore that died", (r) => record(r, deadPID(), "restore"), { restoring: false, inUse: false }],
    ["another process's restore", (r) => record(r, livePID(), "restore"), { restoring: true, inUse: true }],
    ["another process's work", (r) => record(r, livePID(), "configure"), { restoring: false, inUse: true }],
    ["this process's restore", (r) => record(r, process.pid, "restore"), { restoring: true, inUse: false }],
    ["someone unreadable", () => "{ not json", { restoring: false, inUse: true }]
  ])("%s", (_, body, want) => {
    const dir = tempDir()
    if (body !== undefined) {
      const lock = join(testEnv["XDG_RUNTIME_DIR"] ?? "", "local-base", `${R.hash(dir)}.operation.lock`)
      plant(join(lock, "owner.json"), 0o600, body(dir))
    }
    expect({ restoring: ok(R.restoreRunning(dir)), inUse: ok(R.inUse(dir)) }).toEqual(want)
  })
})

describe("the gateway's lock", () => {
  const locked = (port = 28390) => {
    const r = new R.Root(newRoot())
    const lockDir = join(r.dir, "runtime", "gateway.lock")
    const ownerFile = join(lockDir, "owner.json")
    return {
      r,
      lockDir,
      ownerFile,
      release: ok(R.lockAs(r, "127.0.0.1", port, "", "")),
      damage: () => fs.writeFileSync(ownerFile, "{ not json"),
      age: () => fs.utimesSync(lockDir, new Date(0), new Date(0))
    }
  }

  test("goes to one gateway, and names it until it's released", () => {
    const { r, lockDir, release } = locked()
    expect(R.ownerState(r)).toMatchObject({ state: "active", owner: { pid: process.pid, port: 28390 } })
    expect(r.instance?.instanceToken).toBe(R.ownerState(r).owner?.instanceToken ?? "missing")
    expect(fail(R.lock(r, "127.0.0.1", 1)).message).toBe(
      `another LocalBase gateway (pid ${process.pid}) is serving ${r.dir}`
    )
    ok(release)
    expect([fs.existsSync(lockDir), R.ownerState(r).state]).toEqual([false, "missing"])
  })

  test("that was taken over survives the first owner's release", () => {
    const { r, lockDir, release, damage, age } = locked()
    damage()
    age()
    const releaseSecond = ok(R.lockAs(r, "127.0.0.1", 28391, "", ""))
    ok(release)
    expect(R.ownerState(r)).toMatchObject({ state: "active", owner: { port: 28391 } })
    ok(releaseSecond)
    expect(fs.existsSync(lockDir)).toBe(false)
  })

  test("that can't be read may be one being made: it isn't taken, nor released", () => {
    const { r, lockDir, release, damage } = locked()
    damage()
    expect(R.ownerState(r).state).toBe("invalid")
    expect(fail(R.lock(r, "127.0.0.1", 1)).message).toBe(`another LocalBase gateway is starting on ${r.dir}`)
    ok(release)
    expect(fs.existsSync(lockDir)).toBe(true)
  })

  test("that a kill left without its owner's record is free at once", () => {
    const { r, ownerFile } = locked()
    fs.rmSync(ownerFile)
    expect(R.ownerState(r).state).toBe("missing")
    const release = ok(R.lock(r, "127.0.0.1", 28392))
    expect(R.ownerState(r)).toMatchObject({ state: "active", owner: { port: 28392 } })
    ok(release)
    expect(fs.readdirSync(join(r.dir, "runtime")).filter((n) => n.startsWith("gateway.lock"))).toEqual([])
  })

  test("of a dead gateway whose process id another program has is stale, whichever version wrote it", () => {
    const { r, ownerFile } = locked()
    const { processStart, ...owner } = R.ownerState(r).owner!
    expect(processStart).not.toBe("")
    // This process has the id, but it started at another time, or is a test run and no gateway.
    for (const record of [{ ...owner, processStart: "1.5" }, owner]) {
      fs.writeFileSync(ownerFile, JSON.stringify(record))
      expect(R.ownerState(r).state).toBe("stale")
    }
    ok(R.lock(r, "127.0.0.1", 28393))
    expect(R.ownerState(r)).toMatchObject({ state: "active", owner: { port: 28393 } })
  })

  test("of a dead gateway is stale, and can be cleared", () => {
    const { r, ownerFile } = locked()
    const owner = R.ownerState(r).owner
    fs.writeFileSync(ownerFile, JSON.stringify({ ...owner, pid: deadPID() }))
    expect(R.ownerState(r).state).toBe("stale")
    ok(R.clearStale(r))
    expect(R.ownerState(r).state).toBe("missing")
  })

  test("records a service only by both its id and its token", () => {
    const { r, release } = locked()
    ok(release)
    const recorded = (id: string, token: string) => {
      const releaseService = ok(R.lockAs(r, "127.0.0.1", 1, id, token))
      const owner = R.ownerState(r).owner
      ok(releaseService)
      return [owner?.serviceId, owner?.serviceToken]
    }
    expect([recorded("svc", "tok"), recorded("svc", "")]).toEqual([
      ["svc", "tok"],
      ["", ""]
    ])
  })

  test.each([
    ["0.0.0.0", "127.0.0.1"],
    ["::", "[::1]"],
    ["[::]", "[::1]"],
    ["fe80::1", "[fe80::1]"],
    ["127.0.0.1", "127.0.0.1"],
    ["[::1]", "[::1]"]
  ])("of a gateway on %s has its health at %s", (host, reached) => {
    expect(R.healthURL({ host, port: 1 })).toBe(`http://${reached}:1/health`)
  })
})

describe("a restore that didn't finish", () => {
  test("stops every use of the root but its undo", () => {
    const dir = newRoot()
    const journal = plant(join(dir, R.RESTORE_JOURNAL_NAME))
    const refusal = `Refusing to use ${journal}: a restore did not finish. Run: local-base --root '${dir}' restore --undo`
    expect([fail(R.open(dir)).message, fail(R.init(dir)).message]).toEqual([refusal, refusal])
    ok(R.openForUndo(dir))
  })

  test("someone else could have planted is distrusted, for an undo as well", () => {
    const dir = newRoot()
    plant(join(dir, R.RESTORE_JOURNAL_NAME), 0o666)
    for (const open of [R.open, R.openForUndo]) expect(fail(open(dir)).message).toContain(R.OTHERS_CAN_WRITE)
  })

  test("isn't ruled out where nobody can look", () => {
    expect(failure(R.unfinishedRestore(plant(join(tempDir(), "file"))))?.message).toContain("ENOTDIR")
  })

  test.each([
    ["plain", "plain", ""],
    ["erase\x1b[2K", "erase\\x1b[2K", ""],
    ["café", "café", ""],
    [DEFAULT, DEFAULT, " This is the default root, the one your installed LocalBase uses."]
  ])("because it still runs is named as such: %p", async (name, shown, note) => {
    const dir = join(home(), name)
    plant(join(dir, R.RESTORE_JOURNAL_NAME))
    const held = await run(lease.acquireOperation(dir, "restore"))
    try {
      expect(fail(R.unfinishedRestore(dir)).message).toBe(
        `A restore is running on '${join(home(), shown)}'.${note} Wait for it to finish, then run this again.`
      )
    } finally {
      await run(held.release)
    }
  })
})
