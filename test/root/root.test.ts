// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which directory is the root, what makes one, and who holds it. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import * as lease from "../../src/lease/lease.ts"
import { gatewayPaths } from "../../src/root/lock.ts"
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
const PROBE = join(import.meta.dir, "../lease/probe.ts")

/** Has another process hold a lock until the test is done. */
const heldElsewhere = async (path: string) => {
  fs.mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 })
  const p = Bun.spawn(["bun", PROBE, "hold", path], { stdout: "pipe" })
  const { value } = await p.stdout.getReader().read()
  const [said, child] = Buffer.from(value ?? [])
    .toString()
    .trim()
    .split(" ")
  expect(said).toBe("held")
  holders.push(() => (p.kill("SIGKILL"), process.kill(Number(child), "SIGKILL"), p.exited))
  return p
}
const holders: Array<() => Promise<unknown>> = []
afterEach(() => Promise.all(holders.splice(0).map((end) => end())))

describe("a root whose operation lease is held by", () => {
  const paths = (dir: string) => {
    const base = join(testEnv["XDG_RUNTIME_DIR"] ?? "", "local-base", R.hash(dir) + ".operation")
    return { lock: base + ".db", record: base + ".json", older: base + ".lock" }
  }

  test.each<[string, string, { restoring: boolean; inUse: boolean }]>([
    ["another process's restore", "restore", { restoring: true, inUse: true }],
    ["another process's work", "configure", { restoring: false, inUse: true }],
    ["someone who didn't say who", "", { restoring: false, inUse: true }]
  ])("%s", async (_, operation, want) => {
    const dir = tempDir()
    const p = await heldElsewhere(paths(dir).lock)
    if (operation !== "") plant(paths(dir).record, 0o600, JSON.stringify({ pid: p.pid, operation }))
    expect({ restoring: ok(R.restoreRunning(dir)), inUse: ok(R.inUse(dir)) }).toEqual(want)
  })

  test("nobody, whatever the last one's record says", () => {
    const dir = tempDir()
    const free = { restoring: false, inUse: false }
    const now = () => ({ restoring: ok(R.restoreRunning(dir)), inUse: ok(R.inUse(dir)) })
    expect(now()).toEqual(free)
    plant(paths(dir).record, 0o600, JSON.stringify({ pid: process.pid, operation: "restore" }))
    expect(now()).toEqual(free)
  })

  test("this process's restore, which isn't in its own way", () => {
    const dir = tempDir()
    const held = ok(lease.acquireOperation(dir, "restore"))
    expect({ restoring: ok(R.restoreRunning(dir)), inUse: ok(R.inUse(dir)) }).toEqual({ restoring: true, inUse: false })
    ok(held.release)
  })
})

describe("the gateway's lock", () => {
  const locked = (port = 28390) => {
    const r = new R.Root(newRoot())
    return { r, ...gatewayPaths(r.dir), release: ok(R.lockAs(r, "127.0.0.1", port, "", "")) }
  }
  /** A root whose gateway was killed. */
  const killed = () => {
    const l = locked()
    const said = fs.readFileSync(l.record, "utf8")
    ok(l.release)
    fs.writeFileSync(l.record, said)
    return l
  }

  test("goes to one gateway, and names it until it's released", () => {
    const { r, record, release } = locked()
    expect(R.ownerState(r)).toMatchObject({ state: "active", owner: { pid: process.pid, port: 28390 } })
    expect(r.instance?.instanceToken).toBe(R.ownerState(r).owner?.instanceToken ?? "missing")
    expect(fail(R.lock(r, "127.0.0.1", 1)).message).toBe(
      `another LocalBase gateway (pid ${process.pid}) is serving ${r.dir}`
    )
    ok(release)
    expect([fs.existsSync(record), R.ownerState(r).state]).toEqual([false, "missing"])
  })

  test("released twice leaves the next gateway's alone", () => {
    const { r, release } = locked()
    ok(release)
    const releaseSecond = ok(R.lockAs(r, "127.0.0.1", 28391, "", ""))
    ok(release)
    expect(R.ownerState(r)).toMatchObject({ state: "active", owner: { port: 28391 } })
    ok(releaseSecond)
  })

  test("isn't taken from a gateway that hasn't said who it is", async () => {
    const r = new R.Root(newRoot())
    await heldElsewhere(gatewayPaths(r.dir).lock)
    expect(R.ownerState(r)).toMatchObject({ state: "unknown", owner: undefined })
    expect((await run(Effect.flip(R.lock(r, "127.0.0.1", 1)))).message).toBe(
      `another LocalBase gateway is serving ${r.dir}`
    )
    expect(await run(R.inUse(r.dir))).toBe(true)
  })

  test("of a killed gateway is stale though its process id lives on, and goes to the next at once", () => {
    const { r } = killed()
    expect(R.ownerState(r)).toMatchObject({ state: "stale", owner: { pid: process.pid } })
    expect(ok(R.inUse(r.dir))).toBe(false)
    const release = ok(R.lock(r, "127.0.0.1", 28393))
    expect(R.ownerState(r)).toMatchObject({ state: "active", owner: { port: 28393 } })
    ok(release)
  })

  test("of a killed gateway can be cleared, but not a running one's", () => {
    const { r } = killed()
    ok(R.clearStale(r))
    expect(R.ownerState(r).state).toBe("missing")
    const release = ok(R.lock(r, "127.0.0.1", 28394))
    ok(R.clearStale(r))
    expect(R.ownerState(r).state).toBe("active")
    ok(release)
  })

  test("of a gateway that can't say who it is isn't kept", () => {
    const r = new R.Root(newRoot())
    fs.mkdirSync(join(gatewayPaths(r.dir).record, "in-the-way"), { recursive: true })
    fail(R.lock(r, "127.0.0.1", 1))
    expect([R.ownerState(r).state, r.instance]).toEqual(["missing", undefined])
  })

  describe("of an older version", () => {
    const older = (body: (dir: string) => string) => {
      const r = new R.Root(newRoot())
      const dir = gatewayPaths(r.dir).older
      plant(join(dir, "owner.json"), 0o600, body(r.dir))
      return { r, dir }
    }
    const record = (root: string, pid: number) =>
      JSON.stringify({
        version: 2,
        instanceId: "i",
        root,
        rootHash: "h",
        pid,
        startedAt: "",
        host: "",
        port: 1,
        instanceToken: "t"
      })

    test("is left to its gateway, and the refusal says to stop that first", () => {
      const gateway = Bun.spawn(["bun", "-e", "await Bun.sleep(1e6)", "serve"])
      holders.push(() => (gateway.kill(), gateway.exited))
      const { r, dir } = older((root) => record(root, gateway.pid))
      expect(R.ownerState(r)).toMatchObject({ state: "active", owner: { pid: gateway.pid } })
      expect(fail(R.lock(r, "127.0.0.1", 1)).message).toContain(
        `(pid ${gateway.pid}) is serving ${r.dir}. Stop it first`
      )
      expect(fail(R.lock(r, "127.0.0.1", 1)).message).toContain(`delete the folder ${dir}, then try again`)
      expect([fs.existsSync(dir), ok(R.inUse(r.dir))]).toEqual([true, true])
    })

    test("isn't taken when it can't be read, and the refusal names the folder", () => {
      const { r, dir } = older(() => "{ not json")
      expect(R.ownerState(r).state).toBe("unknown")
      expect(fail(R.lock(r, "127.0.0.1", 1)).message).toContain(`delete the folder ${dir}, then try again`)
      expect(fs.existsSync(dir)).toBe(true)
    })

    test.each([
      ["is dead", deadPID],
      // This process, which is a test run and no gateway.
      ["has a process id that another program has now", () => process.pid]
    ])("goes when its gateway %s", (_, pid) => {
      const { r, dir } = older((root) => record(root, pid()))
      expect(R.ownerState(r).state).toBe("missing")
      ok(ok(R.lock(r, "127.0.0.1", 1)))
      expect(fs.existsSync(dir)).toBe(false)
    })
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
