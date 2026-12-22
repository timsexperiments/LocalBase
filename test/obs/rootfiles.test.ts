// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a gateway checks in its root before it starts, what it keeps of its stderr, and why it refused to start. */
import { afterAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import {
  checkRootFiles,
  clearStartRefusal,
  logStartRefusal,
  recordStartRefusal,
  startRefusal
} from "../../src/obs/rootfiles.ts"
import { boundServiceStderr, inspectServiceStderr, MAX_SERVICE_STDERR, stderrPaths } from "../../src/obs/stderr.ts"
import { UnsafeFileError } from "../../src/safefile/safefile.ts"
import { cleanup, outcome, outsider, perm, read, size, tempDir } from "./helpers.ts"

afterAll(cleanup)

describe("the service's captured stderr", () => {
  const captured = (text?: string) => {
    const root = tempDir()
    const [active, archive] = stderrPaths(root)
    fs.mkdirSync(dirname(active), { mode: 0o700 })
    if (text !== undefined) fs.writeFileSync(active, text)
    return { root, active, archive, bound: () => outcome(boundServiceStderr(root)) }
  }

  test.each([
    ["missing", undefined],
    ["full", "x".repeat(MAX_SERVICE_STDERR)]
  ])("is left alone when %s", (_, text) => {
    const { active, archive, bound } = captured(text)
    bound()
    expect([read(active).length, fs.existsSync(archive)]).toEqual([text?.length ?? 0, false])
  })

  test("past its limit moves its newest part to the one private archive, and empties in place", () => {
    const { active, archive, bound } = captured("OLDEST" + "x".repeat(MAX_SERVICE_STDERR - 6) + "NEWEST")
    const { ino } = fs.statSync(active)
    bound()
    expect([size(active), fs.statSync(active).ino]).toEqual([0, ino])
    expect([size(archive), perm(archive)]).toEqual([MAX_SERVICE_STDERR, 0o600])
    expect([read(archive).endsWith("NEWEST"), read(archive).includes("OLDEST")]).toEqual([true, false])
    fs.writeFileSync(active, "n".repeat(MAX_SERVICE_STDERR + 1))
    bound()
    expect([read(archive).includes("NEWEST"), fs.readdirSync(dirname(active)).length]).toEqual([false, 2])
  })

  test("is described without what it says, and not at all when empty", () => {
    const { root, active, archive } = captured()
    expect(inspectServiceStderr(root)).toBeUndefined()
    fs.writeFileSync(active, "")
    expect(inspectServiceStderr(root)).toBeUndefined()
    fs.writeFileSync(active, "private text")
    const about = { path: active, modifiedAt: expect.stringMatching(/./) }
    expect(inspectServiceStderr(root)).toMatchObject({ ...about, bytes: 12, archiveBytes: 0 })
    fs.writeFileSync(archive, "old")
    fs.truncateSync(active, 0)
    expect(inspectServiceStderr(root)).toMatchObject({ bytes: 0, archiveBytes: 3 })
  })

  test("is refused as a link, and nothing is said of the file it points at", () => {
    const { root, active, archive, bound } = captured()
    const other = outsider()
    fs.symlinkSync(other.path, active)
    expect(bound()).toMatchObject({ _tag: "UnsafeFileError", problem: expect.stringContaining("symbolic link") })
    expect(inspectServiceStderr(root)).toBeUndefined()
    other.expectUntouched()
    expect(fs.existsSync(archive)).toBe(false)
  })
})

describe("a root's own files", () => {
  const FILES = [
    ...["events", "events.2", "audit", "audit.2"].map((name) => `logs/${name}.jsonl`),
    "logs/service-stderr.log",
    "logs/service-stderr.log.1",
    "runs/run_a.json",
    "runtime/model-operations.json",
    "runtime/start-refusal.json"
  ]
  const problems = (root: string) =>
    Effect.runSync(checkRootFiles(root)).map((e) => [e.path.slice(root.length + 1), e.problem])
  const LINK = expect.stringContaining("symbolic link")

  const rootWith = (place: (path: string) => void) => {
    const root = tempDir()
    for (const dir of ["logs", "runs", "runtime"]) fs.mkdirSync(join(root, dir), { mode: 0o700 })
    for (const file of FILES) place(join(root, file))
    return root
  }

  test("are safe when they're real and private, or not there", () => {
    expect(problems(rootWith((path) => fs.writeFileSync(path, "x", { mode: 0o600 })))).toEqual([])
    expect(problems(tempDir())).toEqual([])
  })

  test("are each named when they're links", () => {
    const other = outsider()
    const found = problems(rootWith((path) => fs.symlinkSync(other.path, path)))
    expect(found.sort()).toEqual(FILES.map((file) => [file, LINK]).sort())
    other.expectUntouched()
  })

  test.each(["logs", "runs", "runtime"])("aren't looked for through a linked %s directory", (dir) => {
    const root = tempDir()
    fs.symlinkSync(rootWith((path) => fs.symlinkSync("/dev/null", path)) + `/${dir}`, join(root, dir))
    expect(problems(root)).toEqual([[dir, LINK]])
  })

  test("are refused when a file is in a directory's place", () => {
    const root = tempDir()
    fs.writeFileSync(join(root, "logs"), "")
    expect(problems(root)).toEqual([["logs", "it is not a directory"]])
  })
})

describe("a refusal to start", () => {
  const NOW = new Date(Date.UTC(2026, 10, 2, 12))
  const refusal = (problem = "it is a symbolic link") => UnsafeFileError.make("/r/runs/run_a.json", problem)
  const record = (root: string, cause = refusal(), at = NOW) => outcome(recordStartRefusal(root, cause, at))

  test("is new once for each cause, until a start succeeds", () => {
    const root = tempDir()
    expect(record(root)).toBe(true)
    expect(record(root, refusal(), new Date(NOW.getTime() + 60_000))).toBe(false)
    expect(outcome(startRefusal(root))?.since).toBe("2026-11-02T12:00:00Z")
    expect(record(root, refusal("it has another hard link"))).toBe(true)
    outcome(clearStartRefusal(root))
    expect(outcome(startRefusal(root))).toBeUndefined()
    expect(record(root)).toBe(true)
  })

  test("is never recorded through a linked directory, and then counts as new each time", () => {
    const [root, elsewhere] = [tempDir(), tempDir()]
    fs.symlinkSync(elsewhere, join(root, "runtime"))
    expect([record(root), record(root), fs.readdirSync(elsewhere)]).toEqual([true, true, []])
  })

  test("is logged, unless the log is the unsafe file", () => {
    const logs = join(tempDir(), "logs")
    outcome(logStartRefusal(dirname(logs), logs, refusal()))
    expect(read(join(logs, "events.jsonl"))).toMatch(/gateway\.start-refused.*run_a\.json/)
    const other = outsider()
    fs.rmSync(join(logs, "events.jsonl"))
    fs.symlinkSync(other.path, join(logs, "events.jsonl"))
    outcome(logStartRefusal(dirname(logs), logs, refusal()))
    other.expectUntouched()
  })
})
