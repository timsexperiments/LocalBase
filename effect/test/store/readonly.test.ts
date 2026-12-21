// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/store/read_only_test.go: read-only opens, private copies, tokens and owner records. */
import { beforeEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { basename, join } from "node:path"
import * as lease from "../../src/lease/lease.ts"
import * as Root from "../../src/root/root.ts"
import * as Store from "../../src/store/store.ts"
import { fileID } from "../../src/store/heldFile.ts"
import {
  fileToken,
  OWNER_CLEAN_STOP,
  OWNER_SUFFIX,
  readOwner,
  removeStage,
  setToken,
  STAGE_LOCK_NAME,
  STAGE_MAX_AGE_MS,
  STAGE_PREFIX,
  stageOwnerGone,
  stageParent,
  stageTag,
  sweepStages,
  TOKEN_OFFSET,
  tryLock,
  writeOwner
} from "../../src/store/walFiles.ts"
import {
  cleanUpAfterAll,
  close,
  holdInAnotherProcess,
  newPath,
  open,
  openReadOnly,
  resetEnv,
  rootFiles,
  run,
  runFailure,
  tempDir,
  testEnv
} from "./helpers.ts"

cleanUpAfterAll()
beforeEach(() => resetEnv())

/** Makes a directory and its files read-only, as a mount or a person might. */
const makeReadOnly = (dir: string) => {
  for (const name of fs.readdirSync(dir)) fs.chmodSync(join(dir, name), 0o400)
  fs.chmodSync(dir, 0o500)
}

/** A stopped root holding a known setting, in the mode asked for. */
const aRoot = async (mode: "wal" | "delete") => {
  const dir = tempDir()
  const path = join(dir, "local-base.db")
  const st = await open(path)
  await run(st.setSetting("known", "stored"))
  if (mode === "delete") await run(st.sql`PRAGMA journal_mode=DELETE`)
  await close(st)
  return { dir, path }
}

/** A copy of a root while a write is only in its -wal, as a kill leaves it, with or without its -shm. */
const aCrashedRoot = async (withSHM: boolean) => {
  const live = newPath()
  const st = await open(live)
  await run(st.sql`PRAGMA wal_autocheckpoint=0`)
  await run(st.setSetting("known", "only in the wal"))
  const dir = tempDir()
  const path = join(dir, "local-base.db")
  for (const suffix of withSHM ? ["", "-wal", "-shm"] : ["", "-wal"]) {
    fs.writeFileSync(path + suffix, fs.readFileSync(live + suffix), { mode: 0o600 })
  }
  await close(st)
  return { dir, path }
}

/** aCrashedRoot, carrying the owner file a real root would have. */
const aCrashedRootWithOwner = async () => {
  const r = await aCrashedRoot(false)
  const token = fileToken(r.path)
  expect(token).not.toBe(0)
  writeOwner(r.path, { token, wal: fileID(r.path + "-wal") })
  return r
}

const wantSetting = async (st: Store.Store, want: string) => expect(await run(st.setting("known"))).toBe(want)

/** The operator-approved text, written out here so a change to the code shows up. */
const approvedRefusal = (path: string) =>
  path +
  "-wal holds writes that may belong to a different copy of this database, so LocalBase didn't open it: " +
  "replaying them could replace or damage this database. If they don't belong here, move " +
  path +
  "-wal somewhere safe and try again. " +
  "If they do, as after copying a whole root, remove " +
  path +
  "-wal-owner and try again. Removing " +
  path +
  "-wal-owner is safe only then."

const opens: ReadonlyArray<readonly [string, (p: string) => Promise<Store.Store>]> = [
  ["Open", open],
  ["OpenReadOnly", openReadOnly]
]

describe("a read-only root", () => {
  // A root that can't be written still reads, by either way of opening, whichever mode it's in, and
  // nothing about it changes.
  test.each([
    ["stopped, rollback", () => aRoot("delete"), "stored"],
    ["stopped, WAL", () => aRoot("wal"), "stored"],
    ["killed, -wal and -shm", () => aCrashedRoot(true), "only in the wal"],
    ["killed, -wal alone", () => aCrashedRoot(false), "only in the wal"]
  ] as const)("still reads: %s", async (_, make, want) => {
    const { dir, path } = await make()
    makeReadOnly(dir)
    try {
      const before = rootFiles(dir)
      for (const [name, opener] of opens) {
        const st = await opener(path)
        await wantSetting(st, want)
        await close(st)
        expect([name, rootFiles(dir)]).toEqual([name, before])
      }
    } finally {
      fs.chmodSync(dir, 0o700)
    }
  })
})

describe("reading", () => {
  // A read-only open leaves a stopped root as it found it, sees a write only in the -wal, and takes its
  // private copy away with it.
  test.each([
    ["clean", () => aRoot("wal"), "stored"],
    ["a write only in -wal", () => aCrashedRoot(false), "only in the wal"]
  ] as const)("a stopped root leaves no trace: %s", async (_, make, want) => {
    const { dir, path } = await make()
    const before = rootFiles(dir)
    const st = await openReadOnly(path)
    await wantSetting(st, want)
    expect(st.stage).not.toBe("")
    await close(st)
    expect(rootFiles(dir)).toBe(before)
    expect(fs.existsSync(st.stage)).toBe(false)
  })

  // A read of a copy says so, so nobody takes it for a live one.
  test("reading a copy says so", async () => {
    const said: Array<string> = []
    const { path } = await aRoot("wal")
    await close(await run(Store.openReadOnlyWith(path, (l) => said.push(l))))
    expect(said).toEqual(["Read a copy of this root's database, as it stood just now."])
    said.length = 0
    const rollback = await aRoot("delete")
    await close(await run(Store.openReadOnlyWith(rollback.path, (l) => said.push(l))))
    expect(said).toEqual([])
  })

  // Opening to read holds nothing once it's done, and closing lets go of the file. A connection left
  // attached would make a later BEGIN EXCLUSIVE in this same process fail against itself.
  test.each([
    ["in place", true],
    ["from a copy", false]
  ])("a read-only open leaves nothing attached: %s", async (_, keepSHM) => {
    const path = newPath()
    await close(await open(path))
    if (keepSHM) fs.writeFileSync(path + "-shm", "", { mode: 0o600 })
    for (let i = 0; i < 3; i++) await close(await openReadOnly(path))
    const { Database } = await import("bun:sqlite")
    const db = new Database(path)
    try {
      db.run("PRAGMA busy_timeout = 0")
      db.run("PRAGMA locking_mode=EXCLUSIVE")
      db.run("BEGIN EXCLUSIVE")
      db.run("ROLLBACK")
    } finally {
      db.close()
    }
  })
})

describe("whose -wal", () => {
  const foreignWAL = async () => fs.readFileSync((await aCrashedRoot(false)).path + "-wal")
  const other = async () => fs.readFileSync((await aRoot("wal")).path) // another database, with a token of its own

  // A -wal with commits in it isn't replayed into a database it didn't come from, however that database
  // got there. Whatever inode the new file gets, the token is what's compared.
  test.each([
    [
      "deleted and written again",
      async (path: string) => {
        const body = await other()
        fs.unlinkSync(path)
        fs.writeFileSync(path, body, { mode: 0o600 })
      }
    ],
    ["overwritten in place", async (path: string) => fs.writeFileSync(path, await other(), { mode: 0o600 })],
    [
      "replaced, keeping the old file",
      async (path: string) => {
        const body = await other()
        fs.renameSync(path, join(tempDir(), "kept.db"))
        fs.writeFileSync(path, body, { mode: 0o600 })
      }
    ],
    [
      "the same file, with the -wal and owner file of another",
      async (path: string) => {
        const from = await aCrashedRootWithOwner()
        fs.writeFileSync(path + OWNER_SUFFIX, fs.readFileSync(from.path + OWNER_SUFFIX), { mode: 0o600 })
      }
    ],
    ["nothing else: the same database, stopped cleanly, and a -wal put beside it", async () => {}],
    [
      "its own recorded -wal replaced, after a crash",
      async (path: string) => writeOwner(path, { token: fileToken(path), wal: "1:1" }) // not the file about to be put there
    ],
    [
      "a database from before tokens",
      async (path: string) => {
        const body = await other()
        body.fill(0, TOKEN_OFFSET, TOKEN_OFFSET + 4)
        fs.writeFileSync(path, body, { mode: 0o600 })
      }
    ]
  ] as const)("a -wal from another database is refused: %s", async (_, replace) => {
    const { dir, path } = await aRoot("wal")
    await replace(path)
    fs.writeFileSync(path + "-wal", await foreignWAL(), { mode: 0o600 })
    const before = rootFiles(dir)
    for (const [name, opener] of [
      ["Open", Store.open],
      ["OpenReadOnly", Store.openReadOnly]
    ] as const) {
      const err = await runFailure(opener(path))
      expect([name, err.message]).toEqual([name, approvedRefusal(path)])
    }
    expect(rootFiles(dir)).toBe(before)
    // The way out it gives.
    fs.renameSync(path + "-wal", join(tempDir(), "kept-wal"))
    await close(await open(path))
  })

  // The token is in the file's own header, once, and stays there.
  test("a database gets one token", async () => {
    const { path } = await aRoot("wal")
    const first = fileToken(path)
    expect(first).not.toBe(0)
    await close(await open(path))
    expect(fileToken(path)).toBe(first)
    expect(readOwner(path)).toEqual({ token: first, wal: OWNER_CLEAN_STOP })
    expect(fileToken((await aRoot("wal")).path)).not.toBe(first)
  })

  // A database from before tokens gets one at its next writable open, and one that arrives with a token
  // and no owner file, as a restored one does, keeps it and gets an owner file.
  test("from before tokens, it gets one", async () => {
    const { path } = await aRoot("delete")
    const b = fs.readFileSync(path)
    b.fill(0, TOKEN_OFFSET, TOKEN_OFFSET + 4)
    fs.writeFileSync(path, b, { mode: 0o600 })
    fs.unlinkSync(path + OWNER_SUFFIX)
    const st = await open(path)
    await wantSetting(st, "stored")
    await close(st)
    expect(fileToken(path)).not.toBe(0)
    expect(fs.existsSync(path + OWNER_SUFFIX)).toBe(true)
  })

  test("restored, with a token and no owner file", async () => {
    const { path } = await aRoot("wal")
    const token = fileToken(path)
    fs.unlinkSync(path + OWNER_SUFFIX)
    await close(await open(path))
    expect(fileToken(path)).toBe(token)
    expect(readOwner(path).token).toBe(token)
  })

  test("replaced cleanly: no -wal, so nothing to judge, and the record follows", async () => {
    const { path } = await aRoot("wal")
    const from = await aRoot("wal")
    fs.writeFileSync(path, fs.readFileSync(from.path), { mode: 0o600 })
    await close(await open(path))
    expect(readOwner(path).token).toBe(fileToken(path))
  })

  // What must keep working: a whole root copied after a clean stop, and one moved after a crash.
  const copyDir = (from: string) => {
    const to = tempDir()
    for (const name of fs.readdirSync(from))
      fs.writeFileSync(join(to, name), fs.readFileSync(join(from, name)), { mode: 0o600 })
    return to
  }

  test("a root copied after a clean stop opens", async () => {
    const { dir, path } = await aRoot("wal")
    const st = await open(join(copyDir(dir), basename(path)))
    await wantSetting(st, "stored")
    await close(st)
  })

  test("a root moved after a crash opens", async () => {
    const { dir, path } = await aCrashedRootWithOwner()
    const to = join(tempDir(), "moved")
    fs.renameSync(dir, to)
    const st = await open(join(to, basename(path)))
    await wantSetting(st, "only in the wal")
    await close(st)
  })

  test("a root copied after a crash is refused, because a copied -wal can't be told from a foreign one, and the way out works", async () => {
    const { dir, path } = await aCrashedRootWithOwner()
    const copied = join(copyDir(dir), basename(path))
    await runFailure(Store.open(copied))
    fs.unlinkSync(copied + OWNER_SUFFIX)
    const st = await open(copied)
    await wantSetting(st, "only in the wal")
    await close(st)
  })

  // The token reaches the main file while the store is open, not only when it closes.
  test("a token is in the file once open, and set only once", async () => {
    const path = newPath()
    const st = await open(path)
    const token = fileToken(path)
    expect(token).not.toBe(0)
    const owner = readOwner(path)
    expect(owner.token).toBe(token)
    expect(owner.wal).not.toBe("-")
    expect(owner.wal).not.toBe(OWNER_CLEAN_STOP)
    await run(setToken(st.sql))
    expect(fileToken(path)).toBe(token)
    await close(st)
  })

  // An open that finds commits in a -wal claims nothing: it can't know whose they are.
  test("an open with commits in the -wal claims nothing", async () => {
    const { path } = await aCrashedRoot(false)
    const st = await open(path)
    expect(fs.existsSync(path + OWNER_SUFFIX)).toBe(false)
    await wantSetting(st, "only in the wal")
    await close(st)
  })

  // One store closing while another has the database open isn't a clean stop.
  test("another closing is not a clean stop", async () => {
    const path = newPath()
    const one = await open(path)
    await close(await open(path))
    const got = readOwner(path)
    expect(got.wal).not.toBe(OWNER_CLEAN_STOP)
    expect(got.wal).not.toBe("-")
    await close(one)
  })

  // A different database put under a crashed root's own -wal: only the token can tell.
  test("a different database under its own -wal is refused", async () => {
    const { path } = await aCrashedRootWithOwner()
    fs.writeFileSync(path, fs.readFileSync((await aRoot("wal")).path), { mode: 0o600 })
    await runFailure(Store.open(path))
  })

  // The refusal is approved text. It names both files, because removing the wrong one loses writes.
  test("the refusal names what to remove", async () => {
    const path = newPath()
    await close(await open(path))
    fs.writeFileSync(path + "-wal", new Uint8Array(4096), { mode: 0o600 })
    expect((await runFailure(Store.openReadOnly(path))).message).toBe(approvedRefusal(path))
    expect((await runFailure(Store.open(path))).message).toBe(approvedRefusal(path))
  })
})

describe("copies", () => {
  // A copy of files someone may be writing can be torn, so with another process holding the root
  // there's no copy.
  test.each(["gateway", "lease"])(
    "a held root is not copied: %s",
    async (kind) => {
      const r = await run(Root.init(join(tempDir(), "root")))
      await close(await open(r.db))
      const holder = await holdInAnotherProcess("hold-root", [r.dir], "HOLDING", { HOLD_KIND: kind })
      try {
        const err = await runFailure(Store.openReadOnly(r.db))
        expect(err._tag).toBe("InUseError")
      } finally {
        await holder.stop()
      }
      await close(await openReadOnly(r.db))
    },
    30_000
  )

  // A command reading with its own lease isn't racing itself: it reads the copy.
  test("a process holding its own lease can read", async () => {
    const r = await run(Root.init(join(tempDir(), "root")))
    await close(await open(r.db))
    const l = await run(lease.acquireOperation(r.dir, "backup"))
    try {
      await close(await openReadOnly(r.db))
    } finally {
      await run(l.release)
    }
  })

  // Copies a crash left go, once old, if their process has gone. Anything else stays.
  test("left copies are swept", () => {
    const parent = tempDir()
    const now = Date.now()
    const old = new Date(now - 2 * STAGE_MAX_AGE_MS)
    const dead = 1 << 22 // past any pid here
    const make = (name: string, at: Date) => {
      const p = join(parent, name)
      fs.mkdirSync(p, { mode: 0o700 })
      fs.utimesSync(p, at, at)
      return p
    }
    const gone = make(`${STAGE_PREFIX}${dead}-a`, old)
    const recent = make(`${STAGE_PREFIX}${dead}-b`, new Date(now))
    const alive = make(`${STAGE_PREFIX}${process.pid}-c`, old)
    const otherDir = make("something-else", old)
    sweepStages(parent, now)
    expect(fs.existsSync(gone)).toBe(false)
    for (const p of [recent, alive, otherDir]) expect([p, fs.existsSync(p)]).toEqual([p, true])
  })

  // Go ignores what os.RemoveAll can't do: a copy this user can't remove stays, and the sweep, the
  // read and the close go on.
  test("a copy that can't be removed is left, quietly", () => {
    const parent = tempDir()
    const old = new Date(Date.now() - 2 * STAGE_MAX_AGE_MS)
    const dead = 1 << 22
    const stuck = join(parent, `${STAGE_PREFIX}${dead}-a`)
    const gone = join(parent, `${STAGE_PREFIX}${dead}-b`)
    for (const p of [stuck, gone]) fs.mkdirSync(p, { mode: 0o700 })
    fs.mkdirSync(join(stuck, "sub"))
    fs.writeFileSync(join(stuck, "sub", "f"), "x")
    fs.chmodSync(join(stuck, "sub"), 0o500)
    for (const p of [stuck, gone]) fs.utimesSync(p, old, old)
    try {
      expect(() => sweepStages(parent, Date.now())).not.toThrow()
      expect(fs.existsSync(gone)).toBe(false)
      expect(fs.existsSync(join(stuck, "sub", "f"))).toBe(true)
      expect(() => removeStage(stuck)).not.toThrow()
    } finally {
      fs.chmodSync(join(stuck, "sub"), 0o700)
    }
  })

  // strconv.ParseUint takes no sign, so neither build reads "+123" as a token.
  test("an owner token with a sign can't be read", () => {
    const path = newPath()
    for (const text of ["+123 stopped", "-1 stopped", " 1 stopped", "123"]) {
      fs.writeFileSync(path + OWNER_SUFFIX, text)
      expect(() => readOwner(path)).toThrow("the owner file can't be read")
    }
    fs.writeFileSync(path + OWNER_SUFFIX, "0123 stopped")
    expect(readOwner(path)).toEqual({ token: 123, wal: "stopped" })
  })

  // A pid can be reused. The lock is what says, so a live process with the dead owner's pid doesn't
  // keep a copy. With no lock file there's only the pid to go by.
  test("a reused pid does not keep a copy", () => {
    const parent = tempDir()
    const alive = process.ppid
    const stage = (name: string, lock: boolean) => {
      const p = join(parent, `${STAGE_PREFIX}${alive}-${name}`)
      fs.mkdirSync(p, { mode: 0o700 })
      if (lock) fs.writeFileSync(join(p, STAGE_LOCK_NAME), "", { mode: 0o600 })
      return p
    }
    const name = (p: string) => basename(p).slice(STAGE_PREFIX.length)
    const unheld = stage("unheld", true)
    expect(stageOwnerGone(unheld, name(unheld))).toBe(true)
    const nolock = stage("nolock", false)
    expect(stageOwnerGone(nolock, name(nolock))).toBe(false)
    const gone = join(parent, `${STAGE_PREFIX}${1 << 22}-x`)
    fs.mkdirSync(gone, { mode: 0o700 })
    expect(stageOwnerGone(gone, name(gone))).toBe(true)
  })

  // A process killed while reading leaves its copy. That copy is named as left, any age, and goes only
  // when asked. One a live process holds is named as reading. Another root's isn't this root's business.
  test("a killed read's copy is found and removed", async () => {
    const makeRoot = async () => {
      const r = await run(Root.init(join(tempDir(), "root")))
      await close(await open(r.db))
      return r
    }
    const mine = await makeRoot()
    const other = await makeRoot()
    const holder = await holdInAnotherProcess("read-copy", [mine.db], "HOLDING ")
    const otherHolder = await holdInAnotherProcess("read-copy", [other.db], "HOLDING ")
    try {
      const stage = holder.line.slice("HOLDING ".length).trim()
      const otherStage = otherHolder.line.slice("HOLDING ".length).trim()
      expect(basename(stage).startsWith(STAGE_PREFIX)).toBe(true)
      const fd = fs.openSync(join(stage, STAGE_LOCK_NAME), "r")
      expect(tryLock(fd)).toBe(false) // a copy in use holds its lock
      fs.closeSync(fd)
      let found = await run(Store.readCopies(mine.dir))
      expect([found.left, found.reading.map((c) => c.path)]).toEqual([[], [stage]])
      const reading = found.reading[0]
      if (reading === undefined) throw new Error("no copy")
      await runFailure(Store.removeReadCopy(reading))
      await holder.kill()
      expect(fs.existsSync(stage)).toBe(true) // it stays until asked
      found = await run(Store.readCopies(mine.dir))
      expect([found.reading, found.left.map((c) => c.path)]).toEqual([[], [stage]])
      const left = found.left[0]
      if (left === undefined) throw new Error("no copy")
      expect(left.bytes).toBeGreaterThan(0)
      expect(basename(stage)).toContain(await run(stageTag(mine.dir)))
      await run(Store.removeReadCopy(left))
      expect(fs.existsSync(stage)).toBe(false)
      expect(fs.existsSync(otherStage)).toBe(true)
    } finally {
      await holder.kill()
      await otherHolder.kill()
    }
  }, 30_000)

  // A symlink with a copy's name isn't a copy, so nothing is removed through it, listed or swept.
  test("a symlink named like a copy is not followed", async () => {
    const parent = await run(stageParent)
    const r = join(tempDir(), "root")
    const precious = tempDir()
    fs.writeFileSync(join(precious, "keep"), "x", { mode: 0o600 })
    const link = join(parent, `${STAGE_PREFIX}${1 << 22}-${await run(stageTag(r))}-x`)
    fs.symlinkSync(precious, link)
    sweepStages(parent, Date.now() + 2 * STAGE_MAX_AGE_MS)
    const found = await run(Store.readCopies(r))
    expect(found.left.length + found.reading.length).toBe(0)
    await runFailure(Store.removeReadCopy({ path: link, bytes: 0 }))
    expect(fs.existsSync(join(precious, "keep"))).toBe(true)
  })

  // A copy can be in the temp folder, from when there was no cache folder, and it's swept all the same.
  test("a copy in the temp folder is swept", async () => {
    const temp = testEnv["TMPDIR"] ?? ""
    const old = new Date(Date.now() - 2 * STAGE_MAX_AGE_MS)
    const left = join(temp, `${STAGE_PREFIX}${1 << 22}-x`)
    fs.mkdirSync(left, { mode: 0o700 })
    fs.utimesSync(left, old, old)
    const path = newPath()
    await close(await open(path))
    const st = await openReadOnly(path)
    expect(st.stage).not.toBe("")
    expect(fs.existsSync(left)).toBe(false)
    await close(st)
  })

  test("readablePath and privateCopy give a file to read and take it away", async () => {
    const { dir, path } = await aRoot("wal")
    const readable = await run(Store.readablePath(path))
    expect(readable.read).not.toBe(path)
    expect(fs.existsSync(readable.read)).toBe(true)
    readable.done()
    expect(fs.existsSync(readable.read)).toBe(false)
    const copy = await run(Store.privateCopy(path))
    expect(fs.readFileSync(copy.read)).toEqual(fs.readFileSync(path))
    copy.done()
    expect(fs.existsSync(copy.read)).toBe(false)
    const rollback = await aRoot("delete")
    const inPlace = await run(Store.readablePath(rollback.path))
    expect(inPlace.read).toBe(rollback.path)
    inPlace.done()
    void dir
  })
})
