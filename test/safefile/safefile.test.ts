// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Files another program could have planted something at: only this user's own plain file is ever read or written. */
import { describe, expect, test } from "bun:test"
import { Effect, Logger, References } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import * as S from "../../src/safefile/safefile.ts"
import { cleanUpAfterAll, fail, mode, ok, plant, tempDir } from "../root/helpers.ts"

cleanUpAfterAll()

const { O_APPEND, O_CREAT, O_RDONLY, O_TRUNC, O_WRONLY } = fs.constants
const uid = process.getuid?.() ?? -1
const read = (path: string) => fs.readFileSync(path, "utf8")

const problemOf = (e: Effect.Effect<unknown, unknown>): string => {
  const err = fail(e)
  if (!(err instanceof S.UnsafeFileError)) throw new Error(`want UnsafeFileError, got ${String(err)}`)
  return err.problem
}

/** Someone's file outside, and whether it's still as it was. */
const outsider = () => {
  const path = plant(join(tempDir(), "victim"), 0o644, "someone's own file\n")
  return { path, untouched: () => read(path) === "someone's own file\n" && mode(path) === 0o644 }
}

const mkfifo = (path: string) => expect(Bun.spawnSync(["mkfifo", "-m", "600", path]).exitCode).toBe(0)

/** What someone can put in a file's place, and what it's refused as. */
const PLANTED: Array<[string, (path: string, victim: string) => void, string]> = [
  ["a symbolic link", (path, victim) => fs.symlinkSync(victim, path), "symbolic link"],
  ["a dangling link", (path, victim) => fs.symlinkSync(`${victim}-not-yet`, path), "symbolic link"],
  ["a second name of a file", (path) => fs.linkSync(plant(`${path}.other`), path), "hard link"],
  ["a FIFO", mkfifo, "not a regular file"],
  ["a directory", (path) => fs.mkdirSync(path), "not a regular file"]
]

describe("opening an owned file", () => {
  const open = (path: string, flags: number, o: S.Options = {}) =>
    Effect.map(S.openOwnedRegularWith(path, flags, o), (fd) => fs.closeSync(fd))

  test("makes it private, whether it's new or was loose", () => {
    const path = join(tempDir(), "log")
    ok(open(path, O_CREAT | O_WRONLY | O_APPEND))
    expect(mode(path)).toBe(0o600)
    fs.chmodSync(path, 0o644)
    ok(open(path, O_WRONLY | O_APPEND))
    expect(mode(path)).toBe(0o600)
    expect(S.isNotExist(fail(open(join(dirname(path), "none"), O_RDONLY)))).toBe(true)
  })

  test.each(PLANTED)("refuses %s", (_, put, problem) => {
    const path = join(tempDir(), "log")
    const victim = outsider()
    put(path, victim.path)
    expect(problemOf(open(path, O_CREAT | O_WRONLY | O_TRUNC))).toContain(problem)
    expect(problemOf(S.checkOwnedRegular(path))).toContain(problem)
    expect(victim.untouched()).toBe(true)
    expect(fs.existsSync(`${victim.path}-not-yet`)).toBe(false)
  })

  test("says what to do about a link, and about a second name", () => {
    const dir = tempDir()
    const link = join(dir, "link")
    fs.symlinkSync("elsewhere", link)
    expect(fail(open(link, O_WRONLY)).message).toBe(
      `Refusing to use ${link}: it is a symbolic link. Remove it, check who can write to ${dir}, then try again.`
    )
    const twice = plant(join(dir, "twice"))
    fs.linkSync(twice, join(dir, "other"))
    expect(fail(open(twice, O_WRONLY)).message).toMatch(/second name points at the same file.*Delete the other name/)
  })

  const replacedBy = (put: (path: string, victim: string) => void) => (path: string, victim: string) => {
    fs.renameSync(path, `${path}.old`)
    put(path, victim)
  }
  const file = replacedBy((path) => void plant(path))
  const link = replacedBy((path, victim) => fs.symlinkSync(victim, path))
  const fifo = replacedBy(mkfifo)
  const secondName = (path: string) => fs.linkSync(path, `${path}.2`)
  test.each<[string, "beforeOpen" | "afterOpen", (path: string, victim: string) => void, number, string]>([
    ["a link, before the open", "beforeOpen", link, O_WRONLY | O_TRUNC, "symbolic link"],
    ["another file, before the open", "beforeOpen", file, O_WRONLY, "changed"],
    ["a FIFO, before the open", "beforeOpen", fifo, O_RDONLY, "not a regular file"],
    ["another file, after the open", "afterOpen", file, O_WRONLY, "changed"],
    ["a link, after the open", "afterOpen", link, O_WRONLY, "symbolic link"],
    ["a second name, after the open", "afterOpen", secondName, O_WRONLY, "hard link"]
  ])("notices a file swapped for %s", (_, when, swap, flags, problem) => {
    const path = plant(join(tempDir(), "log"))
    const victim = outsider()
    expect(problemOf(open(path, flags, { [when]: () => swap(path, victim.path) }))).toContain(problem)
    expect(victim.untouched()).toBe(true)
  })

  test("doesn't hang on a FIFO nobody reads", () => {
    const path = plant(join(tempDir(), "log"))
    expect(fail(open(path, O_WRONLY, { beforeOpen: () => fifo(path, "") }))).toBeDefined()
  })

  test.each([1, 2, 3])("checks the owner before, of what it opened, and after: %d", (at) => {
    let asked = 0
    const o = { uid: () => (++asked === at ? uid + 1 : uid) }
    expect(problemOf(open(plant(join(tempDir(), "log")), O_WRONLY, o))).toContain("another user")
    expect(asked).toBe(at)
  })

  test("reads one, and finds nothing wrong with one that isn't there", () => {
    const path = plant(join(tempDir(), "data"), 0o600, "contents")
    expect(new TextDecoder().decode(ok(S.readOwnedRegular(path)))).toBe("contents")
    ok(S.checkOwnedRegular(path))
    ok(S.checkOwnedRegular(`${path}-missing`))
  })
})

describe("a private write", () => {
  test.each([
    ["atomic", S.writePrivateAtomic],
    ["checked", S.writePrivateChecked]
  ])("that's %s ends private, and a planted temporary name redirects nothing", (_, write) => {
    const path = plant(join(tempDir(), "state.json"), 0o644)
    const victim = outsider()
    fs.symlinkSync(victim.path, `${path}.tmp`)
    ok(write(path, "new"))
    expect([read(path), mode(path), victim.untouched()]).toEqual(["new", 0o600, true])
    expect(fs.readdirSync(dirname(path)).sort()).toEqual(["state.json", "state.json.tmp"])
  })

  test("that's atomic replaces a link, not what it points at", () => {
    const path = join(tempDir(), "state.json")
    const victim = outsider()
    fs.symlinkSync(victim.path, path)
    ok(S.writePrivateAtomic(path, "new"))
    expect([fs.lstatSync(path).isFile(), read(path), victim.untouched()]).toEqual([true, "new", true])
  })

  test.each(PLANTED)("that's checked refuses %s, and leaves it", (_, put, problem) => {
    const path = join(tempDir(), "settings.json")
    const victim = outsider()
    put(path, victim.path)
    const before = fs.lstatSync(path).ino
    expect(problemOf(S.writePrivateChecked(path, "new"))).toContain(problem)
    expect([fs.lstatSync(path).ino, victim.untouched()]).toEqual([before, true])
  })

  test("reaches the disk before it gets its name", () => {
    const path = plant(join(tempDir(), "journal.json"), 0o600, "old")
    const synced: Array<Array<string>> = []
    const sync = (fd: number, temporary: string) => {
      synced.push([dirname(temporary), read(path), read(temporary)])
      S.fullSync(fd)
    }
    ok(S.writePrivateAtomicWith(path, "new", { sync }))
    expect([synced, read(path)]).toEqual([[[dirname(path), "old", "new"]], "new"])
  })

  test("that can't reach the disk leaves the old file, and nothing beside it", () => {
    const path = plant(join(tempDir(), "journal.json"), 0o600, "old")
    const sync = () => {
      throw new Error("PLANTED")
    }
    expect(fail(S.writePrivateAtomicWith(path, "new", { sync })).message).toContain("PLANTED")
    expect([read(path), fs.readdirSync(dirname(path))]).toEqual(["old", ["journal.json"]])
  })

  test("is synced by a call that says when it can't", () => {
    const fd = fs.openSync(plant(join(tempDir(), "f")), "r+")
    S.fullSync(fd)
    fs.closeSync(fd)
    expect(() => S.fullSync(fd)).toThrow()
  })

  test("that was refused is logged by its path alone, and nothing else is", () => {
    const lines: Array<string> = []
    const logger = Logger.make(({ message, fiber, logLevel }) => {
      lines.push(`${logLevel} ${JSON.stringify([message, fiber.getRef(References.CurrentLogAnnotations)])}`)
    })
    const link = join(tempDir(), "cache.json")
    fs.symlinkSync("elsewhere", link)
    const write = S.writePrivateChecked(link, "PRIVATE").pipe(Effect.catch(S.warnRefusedWrite))
    const others = Effect.andThen(S.warnRefusedWrite(undefined), S.warnRefusedWrite(new Error("disk trouble")))
    Effect.runSync(Effect.andThen(others, write).pipe(Effect.provide(Logger.layer([logger]))))
    expect(lines).toEqual([expect.stringMatching(/^Warn .*root\.write-refused/)])
    expect(lines[0]).toContain(link)
    expect(lines[0]).not.toContain("PRIVATE")
  })
})

describe("publishing", () => {
  test("only goes to a real directory, given whole", () => {
    const dir = tempDir()
    const link = join(tempDir(), "link")
    fs.symlinkSync(dir, link)
    fs.mkdirSync(join(dir, "sub"))
    expect(ok(S.realDir(dir))).toBe(dir)
    expect(fail(S.realDir("relative/dir"))).toBeInstanceOf(S.NotAbsoluteError)
    for (const bad of [link, join(link, "sub"), join(dir, "missing"), plant(join(dir, "file"))])
      expect(fail(S.realDir(bad))).toBeInstanceOf(S.NotRealDirError)
  })

  test.skipIf(process.platform !== "darwin").each(["/tmp", "/var", "/etc"])("knows the system's own link %s", (dir) => {
    expect(ok(S.realDir(dir))).toBe(`/private${dir}`)
  })

  test("never replaces a file, and leaves nothing behind", () => {
    const dir = tempDir()
    ok(S.publishNew(dir, "out", ".pre-", "one"))
    expect(fail(S.publishNew(dir, "out", ".pre-", "two"))).toMatchObject({ step: "link", code: "EEXIST" })
    expect([read(join(dir, "out")), mode(join(dir, "out")), fs.readdirSync(dir)]).toEqual(["one", 0o600, ["out"]])
    expect(fail(S.publishNew(join(dir, "missing"), "out", ".pre-", ""))).toMatchObject({
      step: "create",
      message: expect.stringMatching(/^safefile: publish \(create\): /)
    })
  })
})
