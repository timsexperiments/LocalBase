// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A restore that fails, crashes or is killed at any point, and the undo that puts the root back. */
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { Refused, stage, undo } from "../../src/backup/backup.ts"
import { type Journal, journalPath, undo as undoJournal } from "../../src/backup/journal.ts"
import { BEFORE_PREFIX } from "../../src/backup/layout.ts"
import { RESTORE_JOURNAL_NAME } from "../../src/root/files.ts"
import { open as openRoot } from "../../src/root/root.ts"
import {
  backedUpRoot,
  cleanUpAfterAll,
  committing,
  during,
  exitOf,
  fail,
  goodBackup,
  inAnotherProcess,
  isPutBack,
  leftovers,
  newRoot,
  ok,
  rootAsItIs,
  staged,
  stopAt,
  takesAWrite,
  tempDir,
  text,
  tree,
  wholeDatabase,
  write
} from "./helpers.ts"

cleanUpAfterAll()

type Interrupted = Awaited<ReturnType<typeof committing>>

const isBack = async ({ r, before }: Pick<Interrupted, "r" | "before">) => {
  isPutBack(before, r.dir, "runtime")
  expect(leftovers(join(r.dir, ".."))).toEqual([])
  await ok(openRoot(r.dir))
}

const stepsOf = async (interruptedAt?: string) => {
  const steps: Array<string> = []
  const set = await staged()
  const stop = interruptedAt === undefined ? undefined : stopAt(interruptedAt, "fail").step
  await committing(set, {
    step: (at) => {
      steps.push(at)
      return stop?.(at)
    }
  })
  return steps
}

describe("a root is as it was", () => {
  test("after a failure or a crash at any step of a commit", async () => {
    const steps = await stepsOf()
    expect(steps.length).toBeGreaterThanOrEqual(8)
    for (const step of steps) {
      const failed = await committing(await staged(), stopAt(step, "fail"))
      expect([step, text(failed.came)]).toEqual([step, expect.stringContaining("put back")])
      await isBack(failed)

      const crashed = await committing(await staged(), stopAt(step, "crash"))
      expect([step, crashed.came]).toEqual([step, "crashed"])
      expect(text(await fail(openRoot(crashed.r.dir)))).toMatch(/a restore did not finish.*restore --undo/s)
      await ok(undo(crashed.r.dir))
      await isBack(crashed)
    }
  }, 240_000)

  test("after its undo crashes at any step and is run again", async () => {
    const steps = (await stepsOf("finish")).filter((step) => step.startsWith("undo "))
    expect(steps.slice(-2)).toEqual(["undo back local-base.db", "undo released"])
    for (const step of steps) {
      const { step: fails } = stopAt("finish", "fail")
      const { step: crashes } = stopAt(step, "crash")
      const crashed = await committing(await staged(), { step: (at) => fails?.(at) ?? crashes?.(at) })
      expect([step, crashed.came]).toEqual([step, "crashed"])
      await fail(openRoot(crashed.r.dir))
      await ok(undo(crashed.r.dir))
      await isBack(crashed)
      await takesAWrite(crashed.r.db)
    }
  }, 240_000)

  test.each(["hold", "compared", "before"])("after the process is killed at its step %p", async (step) => {
    const { r, res } = await backedUpRoot()
    const before = rootAsItIs(r.dir, "runtime")
    const killed = inAnotherProcess("kill-commit", res.output, r.dir, step)
    expect([killed.signal, killed.out.includes("NOT KILLED")]).toEqual(["SIGKILL", false])
    expect(text(await fail(openRoot(r.dir)))).toContain("restore --undo")
    await ok(undo(r.dir))
    await isBack({ r, before })
    // Only leaving write-ahead logging may change the database's header, and that comes after these two.
    if (step !== "before") expect(new Uint8Array(fs.readFileSync(r.db))).toEqual(before.database)
    await wholeDatabase(r.db)
    await takesAWrite(r.db)
  })

  test("when the restored root fails the checks a gateway makes", async () => {
    const set = await staged()
    const loosen = during("in local-base.db", () => fs.chmodSync(join(set.r.dir, "ui-access.json"), 0o666))
    const failed = await committing(set, loosen)
    expect(text(failed.came)).toMatch(/put back.*other users can change/s)
    await isBack(failed)
  })
})

test.each([
  ["a restore", undefined],
  ["an undo", "before"]
])("%s removes what a restore killed while writing its journal left, and nothing else", async (_, crashAt) => {
  const set = await staged()
  const at = (name: string) => join(set.r.dir, name)
  const left = [1, 2].map((n) => `${RESTORE_JOURNAL_NAME}.${String(n).repeat(16)}.tmp`)
  const others = [`${RESTORE_JOURNAL_NAME}.notes.tmp`, `notes.json.${"1".repeat(16)}.tmp`]
  const link = `${RESTORE_JOURNAL_NAME}.${"a".repeat(16)}.tmp`
  const leave = () => {
    for (const name of [...left, ...others]) write(at(name), "{")
    fs.symlinkSync(at(others[0]!), at(link))
  }
  if (crashAt === undefined) leave()
  await committing(set, crashAt === undefined ? {} : stopAt(crashAt, "crash"))
  if (crashAt !== undefined) {
    leave()
    await ok(undo(set.r.dir))
  }
  const temporary = fs.readdirSync(set.r.dir).filter((name) => name.endsWith(".tmp"))
  expect(temporary.sort()).toEqual([...others, link].sort())
})

describe("a disk that fails", () => {
  const errno = (code: string) => Object.assign(new Error(code), { code })
  const syncing = (sync: (call: number) => Error | undefined) => {
    let call = 0
    return {
      dirSync: () => {
        const e = sync(++call)
        if (e !== undefined) throw e
      }
    }
  }

  test.each([1, 2])("at sync %d puts the root back", async (failing) => {
    const failed = await committing(
      await staged(),
      syncing((call) => (call === failing ? errno("EIO") : undefined))
    )
    expect(text(failed.came)).toContain("put back")
    await isBack(failed)
  })

  test("during the undo too leaves the journal, so the undo can run again", async () => {
    const failed = await committing(
      await staged(),
      syncing((call) => (call >= 3 ? errno("EIO") : undefined))
    )
    expect(text(failed.came)).toContain("so did putting things back")
    expect(text(await fail(openRoot(failed.r.dir)))).toContain("a restore did not finish")
    await ok(undo(failed.r.dir))
    await isBack(failed)
  })

  test("once the journal is gone doesn't unmake a finished restore", async () => {
    const set = await staged()
    let failed = false
    const { came } = await committing(
      set,
      syncing(() => {
        failed = !fs.existsSync(journalPath(set.r.dir))
        return failed ? errno("EIO") : undefined
      })
    )
    expect([failed, came]).toEqual([true, { beforeDir: expect.any(String) }])
    await ok(openRoot(set.r.dir))
  })

  test.each(["EINVAL", "ENOTSUP"])("only because folders can't be synced there is no failure: %s", async (code) => {
    const { came } = await committing(
      await staged(),
      syncing(() => errno(code))
    )
    expect(came).toEqual({ beforeDir: expect.any(String) })
  })

  test("finds the journal on the disk, both times it's written, before anything moves", async () => {
    const set = await staged()
    const moved: Array<boolean> = []
    await committing(set, {
      dirSync: (_dir, fd) => {
        moved.push(fs.readdirSync(set.r.dir).some((n) => n.startsWith(BEFORE_PREFIX)))
        fs.fsyncSync(fd)
      }
    })
    expect(moved.slice(0, 2)).toEqual([false, false])
  })
})

describe("an undo", () => {
  const journal = (more: Partial<Journal> = {}): Journal => ({
    version: 1,
    before: BEFORE_PREFIX + "20260101-000000",
    staging: "",
    had: ["local-base.db", "voices"],
    newRoot: false,
    ...more
  })

  test.each([false, true])(
    "before anything new went in leaves what others made since: database moved %p",
    async (moved) => {
      const { r } = await newRoot()
      const j = journal()
      if (moved) {
        fs.mkdirSync(join(r.dir, j.before), 0o700)
        fs.renameSync(r.db, join(r.dir, j.before, "local-base.db"))
        write(r.db, "not the database")
      }
      const made = { "local-base.db-wal": "someone's writes", "ui-access.json": "made while it waited" }
      for (const [name, body] of Object.entries(made)) write(join(r.dir, name), body)
      await ok(undoJournal(r.dir, j, () => {}, {}))
      for (const [name, body] of Object.entries(made)) expect(fs.readFileSync(join(r.dir, name), "utf8")).toBe(body)
      expect(fs.existsSync(join(r.dir, j.before))).toBe(false)
      await wholeDatabase(r.db)
    }
  )

  test("of a new root leaves nothing, not even what the restored database made beside itself", async () => {
    const target = join(tempDir(), "target")
    const s = await ok(stage(await goodBackup(), target, false))
    s.opts = during("finish", () => {
      for (const suffix of ["-wal", "-shm", "-journal"]) write(join(target, "local-base.db" + suffix), "its own")
      throw new Error("crash")
    })
    await exitOf(s.commit())
    expect(fs.existsSync(join(target, "local-base.db"))).toBe(true)
    await ok(undo(target))
    expect(fs.existsSync(target)).toBe(false)
  })

  test("finishes when the staging folder can't be removed", async () => {
    const set = await staged()
    const stuck = join(set.s.dir, "stuck")
    const crashed = await committing(
      set,
      during("finish", () => {
        write(join(stuck, "file"), "")
        fs.chmodSync(stuck, 0o500)
        throw new Error("crash")
      })
    )
    expect([crashed.came, fs.existsSync(stuck)]).toEqual(["crashed", true])
    await ok(undo(set.r.dir))
    await ok(openRoot(set.r.dir))
    fs.chmodSync(stuck, 0o700)
  })

  const good = ".before-restore-20260101-000000"
  const PRIVATE = "private directory"
  const nothing = () => {}
  test.each<[string, (outside: string) => string, string, (before: string) => void]>([
    [
      "a path out of the root as the old files",
      () => `{"version":1,"before":"../../elsewhere"}`,
      "doesn't make",
      nothing
    ],
    ["an absolute path", (o) => `{"version":1,"before":"${o}"}`, "doesn't make", nothing],
    ["a name off the list", () => `{"version":1,"before":"${good}","had":["../../.ssh"]}`, "doesn't touch", nothing],
    ["a staging path", (o) => `{"version":1,"before":"${good}","staging":"${o}"}`, "doesn't make", nothing],
    ["not a journal", () => "nonsense", "can't be read", nothing],
    ["an unknown field", () => `{"version":1,"before":"${good}","delete":"everything"}`, "can't be read", nothing],
    ["old files others can reach", () => `{"version":1,"before":"${good}"}`, PRIVATE, (d) => fs.mkdirSync(d, 0o755)],
    [
      "old files that are a link",
      () => `{"version":1,"before":"${good}"}`,
      PRIVATE,
      (d) => fs.symlinkSync(tempDir(), d)
    ],
    [
      "a link among the old files",
      () => `{"version":1,"before":"${good}"}`,
      "link",
      (d) => {
        fs.mkdirSync(d, 0o700)
        fs.symlinkSync("/etc/passwd", join(d, "ui-access.json"))
      }
    ]
  ])("refuses a planted journal with %s, and touches nothing", async (_, planted, says, setup) => {
    const parent = tempDir()
    const { r } = await newRoot(parent)
    const outside = join(parent, "outside")
    write(join(outside, "keep"), "keep")
    setup(join(r.dir, good))
    write(join(r.dir, RESTORE_JOURNAL_NAME), planted(outside))
    const before = tree(parent, "root/runtime")
    expect(text(await fail(undo(r.dir)))).toContain(says)
    expect(tree(parent, "root/runtime")).toBe(before)
  })

  test("a planted journal calling the root new can't delete models, logs or runs", async () => {
    const { r } = await newRoot()
    write(join(r.dir, RESTORE_JOURNAL_NAME), `{"version":1,"before":"${good}","newRoot":true}`)
    await ok(undo(r.dir))
    for (const kept of ["models/llm/a.gguf", "logs/events.jsonl", "runs/run_1.json"]) {
      expect([kept, fs.existsSync(join(r.dir, kept))]).toEqual([kept, true])
    }
  })

  test("refuses a journal others can write, as every command does", async () => {
    const { r } = await newRoot()
    write(join(r.dir, RESTORE_JOURNAL_NAME), `{"version":1,"before":"${good}"}`)
    fs.chmodSync(join(r.dir, RESTORE_JOURNAL_NAME), 0o666)
    for (const command of [openRoot(r.dir), undo(r.dir)]) {
      expect(text(await fail<unknown, unknown>(command))).toContain("other users can change it")
    }
  })

  test("of no restore says there is none", async () => {
    const { r } = await newRoot()
    const none = await fail(undo(r.dir))
    expect([none instanceof Refused, text(none)]).toEqual([true, expect.stringContaining("no unfinished restore")])
  })
})
