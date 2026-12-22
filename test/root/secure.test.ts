// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A root is this user's alone: it's closed to others, and refused when they could have changed what it trusts. */
import { beforeEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import type { Options } from "../../src/root/files.ts"
import * as R from "../../src/root/root.ts"
import { checkEntry } from "../../src/root/secure.ts"
import { cleanUpAfterAll, fail, failure, mode, newRoot, ok, plant, resetEnv, tempDir, tempRoot } from "./helpers.ts"

cleanUpAfterAll()
beforeEach(() => resetEnv())

const uid = process.getuid?.() ?? -1
const ME = 1000

/** Everything is this user's, but for one path, which is somebody else's. */
const someoneElseOwns = (theirs: string, me = ME): Options => ({
  uid: () => me,
  owner: (path) => (path === theirs ? ME + 1 : ME)
})

const refusal = (dir: string, o: Options = {}) => {
  const err = fail(R.openWith(dir, o))
  if (!(err instanceof R.UnsafeRootError)) throw err
  return { path: err.path, problem: err.problem }
}

describe("a root", () => {
  test("is made private, and closed again by any use of it", () => {
    const made = join(tempDir(), "a", "root")
    ok(R.init(made))
    expect(mode(made)).toBe(0o700)
    for (const loose of [0o755, 0o775, 0o777]) {
      const dir = tempRoot()
      fs.mkdirSync(dir)
      for (const use of [R.init, R.open]) {
        fs.chmodSync(dir, loose)
        ok(use(dir))
        expect(mode(dir)).toBe(0o700)
      }
    }
  })

  test("someone else owns is refused unchanged, even when its marker can't be read", () => {
    const dir = newRoot()
    const marker = join(dir, R.MARKER_NAME)
    fs.chmodSync(marker, 0o000)
    fs.chmodSync(dir, 0o755)
    expect(refusal(dir, someoneElseOwns(dir))).toEqual({ path: dir, problem: R.OTHER_USER_OWNS })
    expect(mode(dir)).toBe(0o755)
    expect(refusal(dir, someoneElseOwns(marker))).toEqual({ path: marker, problem: R.OTHER_USER_OWNS })

    const empty = tempDir()
    expect(fail(R.initWith(empty, someoneElseOwns(empty)))).toBeInstanceOf(R.UnsafeRootError)
    expect(fs.readdirSync(empty)).toEqual([])
  })

  const refusing = (code: string) => () => {
    throw Object.assign(new Error(code), { code })
  }
  const ignoring = () => {}
  test.each([
    ["the chmod is refused and others can write", 0o777, refusing("EPERM"), R.OTHERS_CAN_WRITE],
    ["the chmod is ignored and others can write", 0o777, ignoring, R.OTHERS_CAN_WRITE],
    ["the chmod is refused and a group can write", 0o770, refusing("EPERM"), R.OTHERS_CAN_WRITE],
    ["the chmod is refused and others can only read", 0o755, refusing("EPERM"), undefined],
    ["the chmod is ignored and others can only read", 0o755, ignoring, undefined],
    ["the volume is read-only", 0o777, refusing("EROFS"), undefined]
  ])("that can't be closed, for %s", (_, permissions, chmod, problem) => {
    const dir = newRoot()
    fs.chmodSync(dir, permissions)
    const err = failure(R.openWith(dir, { group: join(tempDir(), "missing"), chmod }))
    expect(err instanceof R.UnsafeRootError ? err.problem : err).toBe(problem)
  })
})

/** Options whose account files have these contents. An empty string leaves that file out. */
const accounts = (passwd: string, group: string, nsswitch = ""): Options => {
  const dir = tempDir()
  const write = (name: string, body: string) => (body === "" ? join(dir, name) : plant(join(dir, name), 0o600, body))
  return { passwd: write("passwd", passwd), group: write("group", group), nsswitch: write("nsswitch", nsswitch) }
}

const gid = fs.lstatSync(plant(join(tempDir(), "f"))).gid
const me = `me:x:${uid}:${gid}::/home/me:/bin/sh\n`
const mine = `me:x:${gid}:\n`
const PRIVATE_GROUP = accounts(me, mine)
const NO_ACCOUNTS = accounts("", "")

describe("a file a root trusts", () => {
  test.each([
    "ui-access.json",
    "email-delivery.json",
    "catalog-feed.json",
    "credentials/auth-profiles.json",
    "runtime/ui-csrf.key",
    "service/manifest.json",
    "backends.d/planted.json",
    "catalog.d/planted.json"
  ])("is refused when someone else could have put it there: %s", (name) => {
    const dir = newRoot()
    const path = plant(join(dir, name))
    ok(R.open(dir))
    const writable = { path, problem: R.OTHERS_CAN_WRITE }
    expect(refusal(dir, someoneElseOwns(path))).toEqual({ path, problem: R.OTHER_USER_OWNS })
    fs.chmodSync(path, 0o660)
    expect(refusal(dir, NO_ACCOUNTS)).toEqual(writable)
    ok(R.openWith(dir, PRIVATE_GROUP))
    fs.chmodSync(path, 0o666)
    expect(refusal(dir, PRIVATE_GROUP)).toEqual(writable)
  })

  test.each(["credentials", "runtime", "service", "bin", "backends.d", "catalog.d"])(
    "is refused with a directory others can write: %s",
    (name) => {
      const dir = newRoot()
      const path = join(dir, name)
      fs.mkdirSync(path)
      fs.chmodSync(path, 0o777)
      expect(refusal(dir)).toEqual({ path, problem: R.OTHERS_CAN_WRITE })
    }
  )

  test("isn't a model, nor the database or a link, whose owner alone counts", () => {
    const dir = newRoot()
    plant(join(dir, "models", "llm", "m.gguf"), 0o666)
    const db = plant(join(dir, "local-base.db"), 0o666)
    const link = join(dir, "ui-access.json")
    fs.symlinkSync(plant(join(tempDir(), "elsewhere")), link)
    ok(R.open(dir))
    for (const path of [db, link])
      expect(refusal(dir, someoneElseOwns(path))).toEqual({ path, problem: R.OTHER_USER_OWNS })
  })

  test.skipIf(uid === 0)("is judged by the owner it really has", () => {
    expect(failure(checkEntry("/", true, {}))).toBeDefined()
  })
})

test("a refusal says exactly what to run, quoted for a shell", () => {
  const dir = newRoot()
  const file = plant(join(dir, "ui-access.json"), 0o666)
  const said = (o: Options) => fail(R.openWith(dir, o)).message
  const remove = "If you did not put it there, remove it."
  expect(said(someoneElseOwns(""))).toBe(
    `Refusing to use ${file}: other users can change it. If you trust it, run: chmod go-w '${file}'. ${remove}`
  )
  expect(said(someoneElseOwns(file))).toBe(
    `Refusing to use ${file}: another user owns it. If it is yours, run: sudo chown "$(id -un)" '${file}'. ${remove}`
  )
  expect(said(someoneElseOwns(dir))).toBe(
    `Refusing to use ${dir}: another user owns it. If it is yours, run: sudo chown -R "$(id -un)" '${dir}'. ${remove}`
  )
  const withSudo = said(someoneElseOwns("", 0))
  expect(withSudo).toMatch(/running as root.*Run local-base without sudo.*sudo -u /)
  expect(withSudo).not.toContain("chown")
  expect([R.shellQuote("/a b/it's"), R.runAs(-7)]).toEqual([`'/a b/it'\\''s'`, "'#-7'"])
})

describe("whether others can write", () => {
  const writable = (permissions: number, o?: Options) => R.writableByOthers({ mode: permissions, gid }, o)

  test.each([
    [0o666, true, true],
    [0o646, true, true],
    [0o602, true, true],
    [0o664, false, true],
    [0o660, false, true],
    [0o644, false, false],
    [0o600, false, false]
  ])("a file of mode %o: %p with a private group, %p with another", (permissions, withPrivate, withOther) => {
    expect([writable(permissions, PRIVATE_GROUP), writable(permissions, NO_ACCOUNTS)]).toEqual([withPrivate, withOther])
  })

  const daemon = `daemon:x:${uid + 100}:${gid + 100}::/:/bin/sh\n`
  test.each<[string, string, string, string?]>([
    ["is the owner's own", me, mine],
    ["is among others", `${daemon}# a comment\n\n${me}`, `daemon:x:${gid + 100}:\n${mine}`],
    ["is listed locally", me, mine, "passwd: files systemd\ngroup: compat altfiles # local\nhosts: dns\n"],
    ["has nothing to do with a directory", me, mine, "hosts: files dns\n# group: ldap\n"]
  ])("a group is private when it %s", (_, passwd, group, nsswitch = "") => {
    expect(writable(0o664, accounts(passwd, group, nsswitch))).toBe(false)
  })

  test.each<[string, string, string, string?]>([
    ["has another member", me, `me:x:${gid}:me,other\n`],
    ["has another name", me, `staff:x:${gid}:\n`],
    ["is someone else's primary group", `${me}other:x:${uid + 1}:${gid}::/home/o:/bin/sh\n`, mine],
    ["isn't the owner's primary group", `me:x:${uid}:${gid + 1}::/home/me:/bin/sh\n`, mine],
    ["isn't listed", me, `me:x:${gid + 1}:\n`],
    ["has a second name", me, `${mine}shared:x:${gid}:\n`],
    ["has an owner nobody lists", daemon, mine],
    ["has no name, nor its owner one", daemon, `:x:${gid}:\n`],
    ["comes without a list of users", "", mine],
    ["comes without a list of groups", me, ""],
    ["comes with a malformed user", `${me}broken\n`, mine],
    ["comes with users from elsewhere", `${me}+::::::\n`, mine],
    ["may come from a directory", me, mine, "group: files ldap\n"]
  ])("a group isn't private when it %s", (_, passwd, group, nsswitch = "") => {
    expect(writable(0o664, accounts(passwd, group, nsswitch))).toBe(true)
  })

  test("a group isn't private when nobody can tell where accounts come from, nor ever on macOS", () => {
    expect(writable(0o664, { ...PRIVATE_GROUP, nsswitch: tempDir() })).toBe(true)
    if (process.platform === "darwin") expect(writable(0o664)).toBe(true)
  })
})

describe("tightening a root", () => {
  test("closes everything in it but models and programs, and follows no link", () => {
    const dir = tempDir()
    const at = (name: string, permissions: number) => plant(join(dir, name), permissions)
    const secrets = ["local-base.db", "local-base.db-wal", "runs/run_1.json", "logs/events.1.jsonl", "auth.json"]
    const tightened = new Map<string, number>([
      ...secrets.map((name) => [at(name, 0o644), 0o600] as const),
      [at("cache/tool", 0o755), 0o700],
      [at("models/llm/weights.gguf", 0o644), 0o644],
      [at("bin/runtimes/llama-server", 0o755), 0o755]
    ])
    const outside = plant(join(tempDir(), "outside"), 0o644)
    fs.symlinkSync(outside, join(dir, "link"))
    tightened.set(outside, 0o644)
    for (const inside of [dir, join(dir, "runs"), join(dir, "logs")]) {
      fs.chmodSync(inside, 0o755)
      tightened.set(inside, 0o700)
    }
    const failures: Array<string> = []
    expect(R.tightenPermissions(dir, (path) => failures.push(path))).toBeGreaterThan(0)
    expect(new Map([...tightened.keys()].map((path) => [path, mode(path)]))).toEqual(tightened)
    expect([R.tightenPermissions(dir, (path) => failures.push(path)), failures]).toEqual([0, []])
  })

  test("reports what it can't look at", () => {
    const missing = join(tempDir(), "missing")
    const failures: Array<string> = []
    R.tightenPermissions(missing, (path) => failures.push(path))
    expect(failures).toEqual([missing])
  })
})
