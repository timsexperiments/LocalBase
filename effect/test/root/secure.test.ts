// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/root: secure_test.go
import { beforeEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import type { Options } from "../../src/root/files.ts"
import * as R from "../../src/root/root.ts"
import { checkEntry } from "../../src/root/secure.ts"
import {
  cleanUpAfterAll,
  errnoError,
  fail,
  failure,
  ok,
  resetEnv,
  statMode,
  tempDir,
  tempDirRaw,
  tempRoot
} from "./helpers.ts"

cleanUpAfterAll()
beforeEach(() => resetEnv())

const uid = process.getuid?.() ?? -1

const unsafe = (err: unknown): R.UnsafeRootError => {
  if (!(err instanceof R.UnsafeRootError)) throw new Error(`want UnsafeRootError, got ${String(err)}`)
  return err
}

// A directory that is already there is closed to others by init, and by any later use of the root.
test("a root is closed to others", () => {
  for (const loose of [0o755, 0o775, 0o777]) {
    const dir = tempRoot()
    fs.mkdirSync(dir, 0o700)
    fs.chmodSync(dir, loose)
    ok(R.init(dir))
    expect(statMode(dir)).toBe(0o700)
    fs.chmodSync(dir, loose)
    ok(R.open(dir))
    expect(statMode(dir)).toBe(0o700)
  }
})

test("a new root is private", () => {
  const dir = join(tempDirRaw(), "a", "root")
  ok(R.init(dir))
  expect(statMode(dir)).toBe(0o700)
})

// Opening a directory that is not a root changes nothing about it.
test("open leaves other directories alone", () => {
  const dir = tempDirRaw()
  fs.chmodSync(dir, 0o755)
  expect(failure(R.open(dir))).toBeDefined()
  expect(statMode(dir)).toBe(0o755)
})

test("a root owned by another user is refused", () => {
  const dir = tempRoot()
  ok(R.init(dir))
  fs.chmodSync(dir, 0o755)
  const o: Options = { uid: () => uid + 1 }
  expect(unsafe(fail(R.openWith(dir, o))).problem).toBe(R.OTHER_USER_OWNS)
  unsafe(fail(R.initWith(dir, o)))
  expect(statMode(dir)).toBe(0o755)
  const empty = join(tempDirRaw(), "empty")
  fs.mkdirSync(empty, 0o700)
  unsafe(fail(R.initWith(empty, o)))
  expect(fs.existsSync(join(empty, R.MARKER_NAME))).toBe(false)
})

// The check on a file another user really owns.
test.skipIf(uid === 0)("the real owner is read", () => {
  expect(failure(checkEntry("/", true, {}))).toBeDefined()
})

/** Options whose account files have these contents. An empty string leaves that file out. */
const accounts = (passwd: string, group: string, nsswitch: string): Options => {
  const dir = tempDirRaw()
  const write = (name: string, content: string) => {
    const path = join(dir, name)
    if (content !== "") fs.writeFileSync(path, content, { mode: 0o600 })
    return path
  }
  return { passwd: write("passwd", passwd), group: write("group", group), nsswitch: write("nsswitch", nsswitch) }
}

const groupOf = (path: string) => fs.lstatSync(path).gid

/** Options in which a path's group looks like this user's own private group. */
const privateGroup = (path: string): Options => {
  const gid = groupOf(path)
  return accounts(`me:x:${uid}:${gid}::/home/me:/bin/sh\n`, `me:x:${gid}:\n`, "")
}

// Every file a root trusts is refused if someone else could have put it there.
describe("planted files are refused", () => {
  const entries = [
    "ui-access.json",
    "email-delivery.json",
    "catalog-feed.json",
    join("credentials", "auth-profiles.json"),
    join("runtime", "ui-csrf.key"),
    join("service", "manifest.json"),
    join("backends.d", "planted.json"),
    join("catalog.d", "planted.json")
  ]
  const setup = (name: string) => {
    const dir = tempRoot()
    ok(R.init(dir))
    const path = join(dir, name)
    fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    fs.writeFileSync(path, "{}", { mode: 0o600 })
    ok(R.open(dir))
    return { dir, path }
  }
  test.each(entries)("%s", (name) => {
    const { dir, path } = setup(name)
    fs.chmodSync(path, 0o666)
    let err = unsafe(fail(R.open(dir)))
    expect([err.path, err.problem]).toEqual([path, R.OTHERS_CAN_WRITE])
    fs.chmodSync(path, 0o660)
    // Group-writable: refused, unless the group is provably the owner's alone.
    ok(R.openWith(dir, privateGroup(path)))
    err = unsafe(fail(R.openWith(dir, accounts("", "", ""))))
    expect([err.path, err.problem]).toEqual([path, R.OTHERS_CAN_WRITE])
  })
  // The same, for a file another user owns.
  test("owner", () => {
    const { dir, path } = setup(entries[0] ?? "")
    const me = 1000
    const o: Options = { uid: () => me, owner: (p) => (p === path ? me + 1 : me) }
    const err = unsafe(fail(R.openWith(dir, o)))
    expect([err.path, err.problem]).toEqual([path, R.OTHER_USER_OWNS])
  })
})

test("trusted directories are checked", () => {
  for (const name of ["credentials", "runtime", "service", "bin", "backends.d", "catalog.d"]) {
    const dir = tempRoot()
    ok(R.init(dir))
    const path = join(dir, name)
    fs.mkdirSync(path, 0o700)
    fs.chmodSync(path, 0o777)
    expect([name, unsafe(fail(R.open(dir))).path]).toEqual([name, path])
  }
})

// The database and a symbolic link are judged by owner alone.
test("the database and links are judged by owner", () => {
  const dir = tempRoot()
  ok(R.init(dir))
  const db = join(dir, "local-base.db")
  fs.writeFileSync(db, "", { mode: 0o600 })
  fs.chmodSync(db, 0o666)
  const target = join(tempDirRaw(), "elsewhere")
  fs.writeFileSync(target, "", { mode: 0o600 })
  fs.symlinkSync(target, join(dir, "ui-access.json"))
  ok(R.open(dir))
  expect(failure(R.openWith(dir, { owner: (p, u) => (p === db ? u + 1 : u) }))).toBeDefined()
})

// Only what a root trusts is checked: a model file may be shared.
test("other files are not judged", () => {
  const dir = tempRoot()
  ok(R.init(dir))
  fs.mkdirSync(join(dir, "models", "llm"), { recursive: true, mode: 0o700 })
  const f = join(dir, "models", "llm", "m.gguf")
  fs.writeFileSync(f, "", { mode: 0o600 })
  fs.chmodSync(f, 0o666)
  ok(R.open(dir))
})

// A refusal says which path and exactly what to run.
test("refusals say what to run", () => {
  const dir = tempRoot()
  ok(R.init(dir))
  // Owners are injected, so this reads the same whoever runs the test, root included.
  const me = 1000
  const owned =
    (other: string) =>
    (p: string): number =>
      p === other ? me + 1 : me
  const file = join(dir, "ui-access.json")
  fs.writeFileSync(file, "{}", { mode: 0o600 })

  // Others can change a file.
  fs.chmodSync(file, 0o666)
  expect(fail(R.openWith(dir, { uid: () => me, owner: owned("") })).message).toBe(
    `Refusing to use ${file}: other users can change it. If you trust it, run: chmod go-w '${file}'. If you did not put it there, remove it.`
  )
  fs.chmodSync(file, 0o600)

  // Another user owns a file.
  expect(fail(R.openWith(dir, { uid: () => me, owner: owned(file) })).message).toBe(
    `Refusing to use ${file}: another user owns it. If it is yours, run: sudo chown "$(id -un)" '${file}'. If you did not put it there, remove it.`
  )

  // Another user owns the whole root: every file in it needs correcting.
  expect(fail(R.openWith(dir, { uid: () => me, owner: owned(dir) })).message).toBe(
    `Refusing to use ${dir}: another user owns it. If it is yours, run: sudo chown -R "$(id -un)" '${dir}'. If you did not put it there, remove it.`
  )

  // Run with sudo: chown would be the wrong advice.
  const err = unsafe(fail(R.openWith(dir, { uid: () => 0, owner: owned("") })))
  expect(err.problem).toBe(R.RUNNING_AS_ROOT)
  expect(err.message).toContain("Run local-base without sudo")
  expect(err.message).toContain("sudo -u ")
  expect(err.message).not.toContain("chown")

  // A path a shell would misread is quoted.
  expect(R.shellQuote("/a b/it's")).toBe(`'/a b/it'\\''s'`)
  // A user who cannot be named is still named to sudo.
  expect(R.runAs(-7)).toContain("#-7")
})

// A group counts as other people unless it is provably the owner's alone.
describe("group-writable depends on who is in the group", () => {
  const file = join(tempDirRaw(), "f")
  fs.writeFileSync(file, "x", { mode: 0o600 })
  fs.chmodSync(file, 0o664)
  const gid = groupOf(file)
  const me = `me:x:${uid}:${gid}::/home/me:/bin/sh\n`
  const mine = `me:x:${gid}:\n`
  const cases: Array<[string, string, string, string, boolean]> = [
    ["the owner's own group", me, mine, "", false],
    ["listing only the owner", me, `me:x:${gid}:me\n`, "", false],
    [
      "among other accounts",
      `daemon:x:${uid + 100}:${gid + 100}::/:/bin/sh\n# a comment\n\n` + me,
      `daemon:x:${gid + 100}:\n` + mine,
      "",
      false
    ],
    ["another member", me, `me:x:${gid}:me,other\n`, "", true],
    ["only another member", me, `me:x:${gid}:other\n`, "", true],
    ["another name", me, `staff:x:${gid}:\n`, "", true],
    ["someone else's primary group", me + `other:x:${uid + 1}:${gid}::/home/o:/bin/sh\n`, mine, "", true],
    ["not the owner's primary group", `me:x:${uid}:${gid + 1}::/home/me:/bin/sh\n`, mine, "", true],
    ["the group is not listed", me, `me:x:${gid + 1}:\n`, "", true],
    ["the same id under a second name", me, mine + `shared:x:${gid}:\n`, "", true],
    ["the owner is not listed", `daemon:x:${uid + 100}:${gid + 100}::/:/bin/sh\n`, mine, "", true],
    [
      "the owner is not listed, and the group has no name",
      `daemon:x:${uid + 100}:${gid + 100}::/:/bin/sh\n`,
      `:x:${gid}:\n`,
      "",
      true
    ],
    ["no user file", "", mine, "", true],
    ["no group file", me, "", "", true],
    ["a malformed user entry", me + "broken\n", mine, "", true],
    ["a malformed group entry", me, mine + "broken\n", "", true],
    ["users pulled in from elsewhere", me + "+::::::\n", mine, "", true],
    ["groups pulled in from elsewhere", me, mine + "+:::\n", "", true],
    ["local sources", me, mine, "passwd: files systemd\ngroup: compat altfiles # local\nhosts: dns\n", false],
    ["actions between sources", me, mine, "group: files [SUCCESS=merge] systemd\n", false],
    ["groups from a directory", me, mine, "group: files ldap\n", true],
    ["users from a directory", me, mine, "passwd: sss files\n", true],
    ["other maps may use anything", me, mine, "hosts: files dns\n# group: ldap\n", false]
  ]
  test.each(cases)("%s", (_name, passwd, group, nsswitch, othersCanWrite) => {
    fs.chmodSync(file, 0o664)
    expect(R.writableByOthers(fs.lstatSync(file), accounts(passwd, group, nsswitch))).toBe(othersCanWrite)
  })
  test("an unreadable name service configuration", () => {
    fs.chmodSync(file, 0o664)
    // reading a directory fails with something other than not-found
    const o: Options = { ...accounts(me, mine, ""), nsswitch: tempDirRaw() }
    expect(R.writableByOthers(fs.lstatSync(file), o)).toBe(true)
  })
  // Others can write: no group makes that fine. Nobody else can: no group matters.
  test("modes", () => {
    const priv = accounts(me, mine, "")
    for (const [perm, want] of [
      [0o666, true],
      [0o646, true],
      [0o602, true],
      [0o664, false],
      [0o644, false],
      [0o600, false]
    ] as const) {
      fs.chmodSync(file, perm)
      expect([perm, R.writableByOthers(fs.lstatSync(file), priv)]).toEqual([perm, want])
    }
    const unknown = accounts("", "", "")
    for (const [perm, want] of [
      [0o664, true],
      [0o660, true],
      [0o644, false],
      [0o600, false],
      [0o640, false]
    ] as const) {
      fs.chmodSync(file, perm)
      expect([perm, R.writableByOthers(fs.lstatSync(file), unknown)]).toEqual([perm, want])
    }
  })
})

// On macOS, whose accounts aren't in these files, group-writable always counts.
test.skipIf(process.platform !== "darwin")("macOS never counts a group as private", () => {
  const file = join(tempDirRaw(), "f")
  fs.writeFileSync(file, "x", { mode: 0o600 })
  fs.chmodSync(file, 0o664)
  expect(R.writableByOthers(fs.lstatSync(file))).toBe(true)
})

// A refusal for a group says what to run, as one for others does.
test("a group-writable refusal says what to run", () => {
  const dir = ok(R.init(join(tempDirRaw(), "root"))).dir
  const path = join(dir, "backends.d")
  fs.mkdirSync(path, { recursive: true, mode: 0o700 })
  const file = join(path, "mine.json")
  fs.writeFileSync(file, "{}", { mode: 0o600 })
  fs.chmodSync(file, 0o664)
  const o = accounts("", "", "")
  expect(fail(R.openWith(dir, o)).message).toBe(
    `Refusing to use ${file}: other users can change it. If you trust it, run: chmod go-w '${file}'. If you did not put it there, remove it.`
  )
  // Following that advice is enough.
  fs.chmodSync(file, 0o644)
  ok(R.openWith(dir, o))
})

// A root someone else owns gets its own answer, even when its marker can't be read.
describe("open checks owners before reading the marker", () => {
  const setup = () => {
    const dir = ok(R.init(join(tempDirRaw(), "root"))).dir
    const marker = join(dir, R.MARKER_NAME)
    fs.chmodSync(marker, 0o000)
    return { dir, marker }
  }
  const owner =
    (path: string): ((p: string, u: number) => number) =>
    (p, u) =>
      p === path ? u + 1 : u
  const ownedProblem = (p: string) => p === R.OTHER_USER_OWNS || p === R.RUNNING_AS_ROOT
  test("the root", () => {
    const { dir } = setup()
    const err = unsafe(fail(R.openWith(dir, { owner: owner(dir) })))
    expect(err.path).toBe(dir)
    expect(ownedProblem(err.problem)).toBe(true)
  })
  test("the marker", () => {
    const { dir, marker } = setup()
    const err = unsafe(fail(R.openWith(dir, { owner: owner(marker) })))
    expect(err.path).toBe(marker)
    expect(ownedProblem(err.problem)).toBe(true)
  })
})

// Asking whether a directory is a root doesn't change it.
test("open leaves a directory that is not a root alone", () => {
  const dir = join(tempDir(), "plain")
  fs.mkdirSync(dir, 0o755)
  fs.chmodSync(dir, 0o755)
  expect(fail(R.open(dir)).message).toContain("not an initialized LocalBase root")
  expect(statMode(dir)).toBe(0o755)
})

// A directory that stays open to others stops the root, however the chmod went.
describe("a directory that cannot be closed", () => {
  const failing = (code: string | undefined) => (): void => {
    if (code !== undefined) throw errnoError(code)
  }
  const cases: Array<[string, number, () => void, boolean]> = [
    ["chmod refused, others can write", 0o777, failing("EPERM"), true],
    ["chmod accepted and ignored, others can write", 0o777, failing(undefined), true],
    ["chmod refused, a shared group can write", 0o770, failing("EPERM"), true],
    ["chmod refused, others can only read", 0o755, failing("EPERM"), false],
    ["chmod accepted and ignored, others can only read", 0o755, failing(undefined), false],
    ["a read-only volume", 0o777, failing("EROFS"), false]
  ]
  test.each(cases)("%s", (_name, m, chmod, refused) => {
    const dir = tempRoot()
    ok(R.init(dir))
    fs.chmodSync(dir, m)
    try {
      // Nothing can show the group is private.
      const err = failure(R.openWith(dir, { group: join(tempDirRaw(), "no-such-file"), chmod }))
      if (refused) {
        const u = unsafe(err)
        expect(u.problem).toBe(R.OTHERS_CAN_WRITE)
        expect(u.fix).toContain("chmod go-w")
      } else {
        expect(err).toBeUndefined()
      }
    } finally {
      fs.chmodSync(dir, 0o700)
    }
  })
})
