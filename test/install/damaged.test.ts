// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What an install does with a file that is already here and fails its check, or can't be checked. */
import { describe, expect, test } from "bun:test"
import { Effect, Logger, References } from "effect"
import * as fs from "node:fs"
import { type Hash, type Options, sha256File } from "../../src/install/install.ts"
import { reason } from "../../src/install/reason.ts"
import { FileSystemError } from "../../src/safefile/safefile.ts"
import { failureOf, sha256 } from "../effects.ts"
import { type Bytes, BODY, newInstall } from "./helpers.ts"

const DAMAGED: Bytes = new Uint8Array(BODY)
DAMAGED[0]! ^= 1
const WRONG = "0".repeat(64)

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

/** Hashes that are wrong for the first `times` reads. */
const wrongFor = (times: number): Hash => {
  let reads = 0
  return (path) => Effect.suspend(() => (reads++ < times ? Effect.succeed(WRONG) : sha256File(path)))
}
const unreadable: Hash = (path) =>
  Effect.fail(new FileSystemError({ path, code: "EIO", message: `EIO: i/o error, read '${path}'` }))

describe.each(["m.bin", "m.bin.partial"])("a full %s", (name) => {
  test("that is damaged is downloaded again, and the person is told why", async () => {
    const f = newChecked()
    f.write(name, DAMAGED)
    expect(await f.install()).toBeUndefined()
    expect(f.read("m.bin")).toEqual(BODY)
    expect(f.ranges).toEqual([""])
    expect(f.notes()).toEqual([
      `m.bin is damaged or an older version, so LocalBase downloads it again: its checksum should be ${sha256(BODY)}, but is ${sha256(DAMAGED)}.`
    ])
    expect(f.logged.join()).toContain(sha256(DAMAGED))
  })

  test("that reads right the second time is kept, and the person is told", async () => {
    const f = newChecked()
    f.write(name, BODY)
    const { ino } = fs.statSync(f.path(name))
    expect(await f.install({ hash: wrongFor(1) })).toBeUndefined()
    expect([fs.statSync(f.path("m.bin")).ino, f.ranges]).toEqual([ino, []])
    for (const said of [f.notes().join(), f.logged.join()]) expect(said).toContain("two different results")
    expect(f.logged.join()).toContain(WRONG)
  })

  test.each<[string, string, string, (f: ReturnType<typeof newChecked>) => Options]>([
    ["read", "reading it failed (EIO)", "i/o error", () => ({ hash: unreadable })],
    [
      "recorded",
      "can't be locked",
      "unable to open database file",
      (f) => (fs.mkdirSync(f.path(".checksums.json.lock.db")), {})
    ]
  ])("that can't be %s is neither deleted nor downloaded again", async (_, why, cause, broken) => {
    const f = newChecked()
    f.write(name, BODY)
    const failure = await f.install(broken(f))
    expect(failure?.message).toContain(why)
    expect(failure?.message).not.toContain(f.dir)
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

test("a damaged file that the weight budget can't replace stays, and the refusal says what is wrong", async () => {
  const f = newChecked()
  f.write("m.bin", DAMAGED)
  expect((await f.install({ weightBudget: 1 }))?.message).toContain(`but is ${sha256(DAMAGED)}`)
  expect(f.read("m.bin")).toEqual(DAMAGED)
})

test("a download that can't be checked is kept, and the next install checks it again", async () => {
  const f = newChecked()
  expect(reason(await f.install({ hash: unreadable }))).toBe("check_failed")
  expect(await f.install()).toBeUndefined()
  expect([f.read("m.bin"), f.ranges]).toEqual([BODY, [""]])
})
