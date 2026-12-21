// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/safefile: safefile_test.go, sync_test.go, write_test.go, publish_test.go
import { afterAll, describe, expect, test } from "bun:test"
import { Effect, Exit, Logger, References } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import * as S from "../../src/safefile/safefile.ts"

const { O_APPEND, O_CREAT, O_RDONLY, O_TRUNC, O_WRONLY } = fs.constants

const dirs: Array<string> = []
const tempDir = () => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-safefile-")))
  dirs.push(d)
  return d
}
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
})

const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runSync(Effect.result(e))
const fail = <A, E>(e: Effect.Effect<A, E>): E => {
  const r = run(e)
  if (r._tag === "Success") throw new Error("succeeded")
  return r.failure
}
const ok = <A, E>(e: Effect.Effect<A, E>): A => {
  const r = run(e)
  if (r._tag === "Failure") throw new Error(`failed: ${String(r.failure)}`)
  return r.success
}

const mode = (path: string) => fs.statSync(path).mode & 0o777
const mkfifo = (path: string) => expect(Bun.spawnSync(["mkfifo", "-m", "600", path]).exitCode).toBe(0)

const wantUnsafe = (err: unknown, problem: string) => {
  expect(err).toBeInstanceOf(S.UnsafeFileError)
  expect((err as S.UnsafeFileError).problem).toContain(problem)
}

/** A file outside the root that a planted link points at. */
const victim = () => {
  const p = join(tempDir(), "victim")
  const content = "someone's own file\n"
  fs.writeFileSync(p, content, { mode: 0o644 })
  fs.chmodSync(p, 0o644)
  return { path: p, content }
}
const victimUntouched = (v: { path: string; content: string }) => {
  expect(fs.readFileSync(v.path, "utf8")).toBe(v.content)
  expect(mode(v.path)).toBe(0o644)
}

const closeOk = (e: Effect.Effect<number, unknown>) => fs.closeSync(ok(e))

describe("openOwnedRegular", () => {
  test("creates private, tightens, refuses what is planted", () => {
    const dir = tempDir()
    const path = join(dir, "log")
    closeOk(S.openOwnedRegular(path, O_CREAT | O_WRONLY | O_APPEND))
    expect(mode(path)).toBe(0o600)
    fs.chmodSync(path, 0o644)
    closeOk(S.openOwnedRegular(path, O_WRONLY | O_APPEND))
    expect(mode(path)).toBe(0o600)

    expect(S.isNotExist(fail(S.openOwnedRegular(join(dir, "none"), O_RDONLY)))).toBe(true)

    const v = victim()
    const link = join(dir, "link")
    fs.symlinkSync(v.path, link)
    const err = fail(S.openOwnedRegular(link, O_CREAT | O_WRONLY | O_TRUNC))
    wantUnsafe(err, "symbolic link")
    victimUntouched(v)
    const message = (err as S.UnsafeFileError).message
    for (const want of [link, "Remove it", "who can write"]) expect(message).toContain(want)

    const dangling = join(dir, "dangling")
    const gone = join(tempDir(), "not-yet")
    fs.symlinkSync(gone, dangling)
    wantUnsafe(fail(S.openOwnedRegular(dangling, O_CREAT | O_WRONLY)), "symbolic link")
    expect(fs.existsSync(gone)).toBe(false)

    const hard = join(dir, "hard")
    fs.writeFileSync(hard, "x", { mode: 0o600 })
    fs.linkSync(hard, join(dir, "other-name"))
    const hardErr = fail(S.openOwnedRegular(hard, O_WRONLY))
    wantUnsafe(hardErr, "hard link")
    for (const want of ["second name points at the same file", "`ln`", "Delete the other name", "`cp`"]) {
      expect((hardErr as S.UnsafeFileError).message).toContain(want)
    }

    const fifo = join(dir, "fifo")
    mkfifo(fifo)
    wantUnsafe(fail(S.openOwnedRegular(fifo, O_WRONLY)), "not a regular file")

    const sub = join(dir, "sub")
    fs.mkdirSync(sub, { mode: 0o700 })
    wantUnsafe(fail(S.openOwnedRegular(sub, O_RDONLY)), "not a regular file")

    // Someone else's file. Chowning needs root, so this user is told it isn't them.
    const real = process.getuid!()
    wantUnsafe(fail(S.openOwnedRegularWith(path, O_WRONLY, { uid: () => real + 1 })), "another user")
  })

  // A file swapped in after the first check, even a plain one, is noticed.
  test("notices a swap after the open", () => {
    const path = join(tempDir(), "log")
    fs.writeFileSync(path, "x", { mode: 0o600 })
    const plainSwap = () => {
      fs.rmSync(path)
      fs.writeFileSync(path, "y", { mode: 0o600 })
    }
    wantUnsafe(fail(S.openOwnedRegularWith(path, O_WRONLY, { afterOpen: plainSwap })), "changed")
    const linkSwap = () => {
      const target = path + ".target"
      fs.writeFileSync(target, "y", { mode: 0o600 })
      fs.rmSync(path)
      fs.symlinkSync(target, path)
    }
    fs.rmSync(path)
    fs.writeFileSync(path, "x", { mode: 0o600 })
    wantUnsafe(fail(S.openOwnedRegularWith(path, O_WRONLY, { afterOpen: linkSwap })), "symbolic link")
  })

  // A link planted between the check and the open: only O_NOFOLLOW stops a truncate reaching its target.
  test("a link in the window", () => {
    const path = join(tempDir(), "log")
    fs.writeFileSync(path, "x", { mode: 0o600 })
    const v = victim()
    const plantLink = () => {
      fs.rmSync(path)
      fs.symlinkSync(v.path, path)
    }
    wantUnsafe(fail(S.openOwnedRegularWith(path, O_WRONLY | O_TRUNC, { beforeOpen: plantLink })), "symbolic link")
    victimUntouched(v)
  })

  // The original is renamed aside, not removed, so the new file gets another inode.
  test("a plain swap before the open", () => {
    const path = join(tempDir(), "log")
    fs.writeFileSync(path, "x", { mode: 0o600 })
    const plainSwap = () => {
      fs.renameSync(path, path + ".old")
      fs.writeFileSync(path, "y", { mode: 0o600 })
    }
    wantUnsafe(fail(S.openOwnedRegularWith(path, O_WRONLY, { beforeOpen: plainSwap })), "changed")
  })

  // Opened to read, a FIFO is refused as not a plain file; opened to write, with no reader, the open fails.
  test("a FIFO swapped in before the open does not hang it", () => {
    const path = join(tempDir(), "log")
    const fifoSwap = () => {
      fs.rmSync(path)
      mkfifo(path)
    }
    for (const flags of [O_RDONLY, O_WRONLY]) {
      fs.rmSync(path, { force: true })
      fs.writeFileSync(path, "x", { mode: 0o600 })
      const err = fail(S.openOwnedRegularWith(path, flags, { beforeOpen: fifoSwap }))
      if (flags === O_RDONLY) wantUnsafe(err, "not a regular file")
      else expect(err).toBeDefined()
    }
  })

  test("a hard link made after the open", () => {
    const path = join(tempDir(), "log")
    fs.writeFileSync(path, "x", { mode: 0o600 })
    const secondName = () => fs.linkSync(path, path + ".2")
    wantUnsafe(fail(S.openOwnedRegularWith(path, O_WRONLY, { afterOpen: secondName })), "hard link")
  })

  // The path before the open, the file that was opened, and the path after.
  test("checks the owner three times", () => {
    const path = join(tempDir(), "log")
    fs.writeFileSync(path, "x", { mode: 0o600 })
    const real = process.getuid!()
    for (let at = 1; at <= 3; at++) {
      let calls = 0
      const uid = () => (++calls === at ? real + 1 : real)
      wantUnsafe(fail(S.openOwnedRegularWith(path, O_WRONLY, { uid })), "another user")
      expect(calls).toBe(at)
    }
  })

  test("readOwnedRegular and checkOwnedRegular", () => {
    const dir = tempDir()
    const path = join(dir, "data")
    fs.writeFileSync(path, "contents", { mode: 0o600 })
    expect(new TextDecoder().decode(Effect.runSync(S.readOwnedRegular(path)))).toBe("contents")
    ok(S.checkOwnedRegular(join(dir, "missing")))
    ok(S.checkOwnedRegular(path))
    fs.symlinkSync(path, join(dir, "l"))
    wantUnsafe(fail(S.checkOwnedRegular(join(dir, "l"))), "symbolic link")
  })
})

describe("writePrivateAtomic", () => {
  test("a planted temporary name or a link at the path redirects nothing", () => {
    const dir = tempDir()
    const path = join(dir, "state.json")
    ok(S.writePrivateAtomic(path, "one"))
    expect(fs.readFileSync(path, "utf8")).toBe("one")
    expect(mode(path)).toBe(0o600)
    const v = victim()
    fs.symlinkSync(v.path, path + ".tmp")
    ok(S.writePrivateAtomic(path, "two"))
    victimUntouched(v)
    fs.rmSync(path)
    fs.symlinkSync(v.path, path)
    ok(S.writePrivateAtomic(path, "three"))
    victimUntouched(v)
    expect(fs.lstatSync(path).isSymbolicLink()).toBe(false)
    expect(fs.readFileSync(path, "utf8")).toBe("three")
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith(".tmp")) expect(name).toBe("state.json.tmp")
    }
  })

  // The data reaches the disk before the name does.
  test("a private write reaches the disk before its name", () => {
    const dir = tempDir()
    const path = join(dir, "journal.json")
    fs.writeFileSync(path, "old", { mode: 0o600 })
    const synced: Array<string> = []
    const sync = (fd: number, tmp: string) => {
      synced.push(tmp)
      expect(fs.readFileSync(path, "utf8")).toBe("old")
      expect(fs.readFileSync(tmp, "utf8")).toBe("new")
      fs.fsyncSync(fd)
    }
    ok(S.writePrivateAtomicWith(path, "new", { sync }))
    expect(synced).toHaveLength(1)
    expect(dirname(synced[0]!)).toBe(dir)
    expect(synced[0]).not.toBe(path)
    expect(fs.readFileSync(path, "utf8")).toBe("new")
  })

  // A sync that fails is a write that fails: the old file stays, and nothing is left beside it.
  test("a failed sync leaves the file as it was", () => {
    const dir = tempDir()
    const path = join(dir, "journal.json")
    fs.writeFileSync(path, "old", { mode: 0o600 })
    const sync = () => {
      throw new Error("planted sync failure")
    }
    const err = fail(S.writePrivateAtomicWith(path, "new", { sync }))
    expect(String((err as S.FileSystemError).message)).toContain("planted sync failure")
    expect(fs.readFileSync(path, "utf8")).toBe("old")
    expect(fs.readdirSync(dir)).toEqual(["journal.json"])
  })
})

describe("writePrivateChecked", () => {
  test("writes private, and refuses what is planted", () => {
    const dir = tempDir()
    const path = join(dir, "settings.json")
    for (const content of ["one", "two"]) {
      ok(S.writePrivateChecked(path, content))
      expect(fs.readFileSync(path, "utf8")).toBe(content)
    }
    expect(mode(path)).toBe(0o600)
    fs.chmodSync(path, 0o644)
    ok(S.writePrivateChecked(path, "three"))
    expect(mode(path)).toBe(0o600)

    const v = victim()
    const link = join(dir, "linked.json")
    fs.symlinkSync(v.path, link)
    wantUnsafe(fail(S.writePrivateChecked(link, "planted")), "symbolic link")
    victimUntouched(v)
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)

    fs.symlinkSync(v.path, path + ".tmp")
    ok(S.writePrivateChecked(path, "four"))
    victimUntouched(v)

    const hard = join(dir, "hard.json")
    fs.writeFileSync(hard, "x", { mode: 0o600 })
    fs.linkSync(hard, hard + ".other")
    wantUnsafe(fail(S.writePrivateChecked(hard, "y")), "hard link")
    const sub = join(dir, "sub")
    fs.mkdirSync(sub, { mode: 0o700 })
    expect(fail(S.writePrivateChecked(sub, "y"))).toBeInstanceOf(S.UnsafeFileError)
  })

  test("warnRefusedWrite logs refusals only, without contents", () => {
    const lines: Array<string> = []
    const logger = Logger.make(({ message, fiber, logLevel }) => {
      const annotations = fiber.getRef(References.CurrentLogAnnotations)
      lines.push(`${logLevel} ${JSON.stringify(message)} ${JSON.stringify(annotations)}`)
    })
    const logged = <A, E>(e: Effect.Effect<A, E>) => Effect.runSync(e.pipe(Effect.provide(Logger.layer([logger]))))
    logged(S.warnRefusedWrite(undefined))
    logged(S.warnRefusedWrite(new Error("disk trouble")))
    expect(lines).toEqual([])
    const v = victim()
    const link = join(tempDir(), "cache.json")
    fs.symlinkSync(v.path, link)
    const exit = Effect.runSyncExit(S.writePrivateChecked(link, "private contents"))
    expect(Exit.isFailure(exit)).toBe(true)
    logged(S.writePrivateChecked(link, "private contents").pipe(Effect.catch(S.warnRefusedWrite)))
    expect(lines).toHaveLength(1)
    const got = lines[0]!
    expect(got).toContain("Warn")
    for (const want of ["root.write-refused", link, "symbolic link"]) expect(got).toContain(want)
    expect(got).not.toContain("private contents")
  })
})

describe("publish", () => {
  test("realDir", () => {
    const dir = tempDir()
    expect(ok(S.realDir(dir))).toBe(dir)
    expect(fail(S.realDir("relative/dir"))).toBeInstanceOf(S.NotAbsoluteError)
    const link = join(tempDir(), "link")
    fs.symlinkSync(dir, link)
    const file = join(dir, "file")
    fs.writeFileSync(file, "")
    for (const bad of [link, join(link, "sub"), join(dir, "missing"), file]) {
      expect(fail(S.realDir(bad))).toBeInstanceOf(S.NotRealDirError)
    }
    if (process.platform === "darwin") {
      expect(ok(S.realDir("/tmp"))).toBe("/private/tmp")
      expect(ok(S.realDir("/var"))).toBe("/private/var")
      expect(ok(S.realDir("/etc"))).toBe("/private/etc")
    }
  })

  test("publishNew never replaces, and leaves nothing behind", () => {
    const dir = tempDir()
    const leftovers = () => fs.readdirSync(dir).filter((n) => n.startsWith(".pre-"))
    ok(S.publishNew(dir, "out", ".pre-", "one"))
    const info = fs.lstatSync(join(dir, "out"))
    expect(info.isFile()).toBe(true)
    expect(info.mode & 0o777).toBe(0o600)
    const over = fail(S.publishNew(dir, "out", ".pre-", "two"))
    expect(over).toBeInstanceOf(S.PublishError)
    expect((over as S.PublishError).step).toBe("link")
    expect((over as S.PublishError).code).toBe("EEXIST")
    expect(fs.readFileSync(join(dir, "out"), "utf8")).toBe("one")
    const missing = fail(S.publishNew(join(dir, "missing"), "out", ".pre-", ""))
    expect((missing as S.PublishError).step).toBe("create")
    expect((missing as S.PublishError).message).toStartWith("safefile: publish (create): ")
    expect(leftovers()).toEqual([])
  })
})

// (*os.File).Sync is F_FULLFSYNC on macOS; fullSync is too, and plain fsync elsewhere.
test("fullSync syncs a file and a directory, and refuses a closed descriptor", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "fullsync-"))
  try {
    const fd = fs.openSync(join(dir, "f"), "w", 0o600)
    fs.writeSync(fd, "x")
    S.fullSync(fd)
    fs.closeSync(fd)
    const d = fs.openSync(dir, fs.constants.O_RDONLY)
    S.fullSync(d)
    fs.closeSync(d)
    expect(() => S.fullSync(fd)).toThrow()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
