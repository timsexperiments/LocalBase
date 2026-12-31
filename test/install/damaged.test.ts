// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What an install does with a file that is already here and fails its check, or can't be checked. */
import { describe, expect, test } from "bun:test"
import { Effect, Logger, References } from "effect"
import * as fs from "node:fs"
import { type Hash, type Options } from "../../src/install/install.ts"
import { reason } from "../../src/install/reason.ts"
import { FileSystemError } from "../../src/safefile/safefile.ts"
import { failureOf, sha256 } from "../effects.ts"
import { type Bytes, BODY, newInstall } from "./helpers.ts"

const DAMAGED: Bytes = new Uint8Array(BODY)
DAMAGED[0]! ^= 1
const WRONG = "0".repeat(64)
const LOCK = ".checksums.json.lock.db"
const NOT_A_DATABASE: Bytes = new TextEncoder().encode("not a database ".repeat(500))

/** An install that keeps what it logged and what it told the person. */
const newChecked = () => {
  const f = newInstall()
  const logged: Array<string> = []
  const logger = Logger.make(
    (o) => void logged.push(Bun.inspect([o.message, o.fiber.getRef(References.CurrentLogAnnotations)]))
  )
  const install = (options: Options = {}) => failureOf(f.effect(options).pipe(Effect.provide(Logger.layer([logger]))))
  return { ...f, install, logged, notes: () => f.events.filter((e) => e.kind === "note").map((e) => e.note) }
}

const unreadable: Hash = (path) =>
  Effect.fail(new FileSystemError({ path, code: "EIO", message: `EIO: i/o error, read '${path}'` }))

const fullDisk: Hash = () =>
  Effect.fail(new FileSystemError({ path: ".checksums.json", code: "ENOSPC", message: "ENOSPC: no space left" }))

/** Reads that give these checksums; the next one fails. */
const reads =
  (...sums: Array<string>): Hash =>
  (path) =>
    Effect.suspend(() => (sums.length > 0 ? Effect.succeed(sums.shift()!) : unreadable(path)))

describe.each(["m.bin", "m.bin.partial"])("a full %s", (name) => {
  test("that is damaged is downloaded again, and the person is told why", async () => {
    const f = newChecked()
    f.write(name, DAMAGED)
    expect(await f.install()).toBeUndefined()
    expect(f.read("m.bin")).toEqual(BODY)
    expect(f.ranges).toEqual([""])
    expect(f.notes()).toEqual([
      `m.bin was damaged or an older version and had to be downloaded again: its checksum should be ${sha256(BODY)}, but is ${sha256(DAMAGED)}.`
    ])
    expect(f.logged.join()).toContain(sha256(DAMAGED))
  })

  test("that reads right the second time is kept, and the person is told", async () => {
    const f = newChecked()
    f.write(name, BODY)
    const { ino } = fs.statSync(f.path(name))
    expect(await f.install({ hash: reads(WRONG, sha256(BODY)) })).toBeUndefined()
    expect([fs.statSync(f.path("m.bin")).ino, f.ranges]).toEqual([ino, []])
    for (const said of [f.notes().join(), f.logged.join()]) expect(said).toContain("two different results")
    expect(f.logged.join()).toContain(WRONG)
  })

  test.each<[string, string, string, (f: ReturnType<typeof newChecked>) => Options]>([
    ["read", "reading it failed (EIO)", "i/o error", () => ({ hash: unreadable })],
    ["recorded on a full disk", "The disk is full", "no space left", () => ({ hash: fullDisk })],
    ["opened", "Check that you may write", "unable to open database file", (f) => (fs.mkdirSync(f.path(LOCK)), {})],
    ["recorded", "Check that you may write", "not a database", (f) => (f.write(LOCK, NOT_A_DATABASE), {})],
    [
      "read the same twice",
      "faulty memory",
      `gave ${WRONG}, the second ${"1".repeat(64)}`,
      () => ({ hash: reads(WRONG, "1".repeat(64)) })
    ],
    [
      "read a second time",
      "reading it failed (EIO). The file is kept. If this happens again, check the disk.",
      WRONG,
      () => ({ hash: reads(WRONG) })
    ]
  ])("that can't be %s is neither deleted nor downloaded again", async (_, why, cause, broken) => {
    const f = newChecked()
    f.write(name, BODY)
    const failure = await f.install(broken(f))
    expect(failure?.message).toContain(why)
    expect(failure?.message).not.toContain(f.dir)
    expect(failure?.message).not.toContain("another LocalBase process")
    const command = 'run "local-base models install test-model"'
    expect(failure?.message).toContain(name === "m.bin" ? command : "To try again, install the model again.")
    expect(reason(failure)).toBe("check_failed")
    expect(f.logged.join()).toContain(cause)
    expect([f.read(name), f.ranges]).toEqual([BODY, []])
  })
})

test("a file that is too long says so before it is downloaded again", async () => {
  const f = newChecked()
  f.write("m.bin.partial", new Uint8Array([...BODY, 0]))
  expect(await f.install()).toBeUndefined()
  expect(f.notes().join()).toContain(`it should be ${BODY.length} bytes, but is ${BODY.length + 1}`)
})

test.each(["m.bin", "m.bin.partial"])("a damaged %s that the weight budget can't replace stays", async (name) => {
  const f = newChecked()
  f.write(name, DAMAGED)
  expect((await f.install({ weightBudget: 1 }))?.message).toContain(`but is ${sha256(DAMAGED)}`)
  expect([f.read(name), f.notes()]).toEqual([DAMAGED, []])
})

test.each([
  ["be read", () => unreadable],
  ["be read the same twice", () => reads(WRONG, "1".repeat(64))]
])("a download that can't %s is kept, and the next install checks it again", async (_, hash) => {
  const f = newChecked()
  expect(reason(await f.install({ hash: hash() }))).toBe("check_failed")
  expect(await f.install()).toBeUndefined()
  expect([f.read("m.bin"), f.ranges]).toEqual([BODY, [""]])
})
