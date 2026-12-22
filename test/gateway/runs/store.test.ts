// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The checkpoint store: writes on another thread, in order per file, the newest state last.
 */
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { CheckpointStore } from "../../../src/gateway/runs/store.ts"
import { tempDir } from "./harness.ts"

const run = <A>(e: Effect.Effect<A>) => Effect.runPromise(e)

describe("checkpoint store", () => {
  test("the last write wins, and a removal after writes removes", async () => {
    const dir = tempDir()
    const s = new CheckpointStore(() => {})
    try {
      const a = join(dir, "a.json")
      const b = join(dir, "b.json")
      for (let i = 0; i < 50; i++) s.write(a, `{"n":${i}}`)
      s.write(b, "1")
      s.remove(b)
      await run(s.flush)
      expect(fs.readFileSync(a, "utf8")).toBe(`{"n":49}`)
      expect((fs.statSync(a).mode & 0o777).toString(8)).toBe("600")
      expect(fs.existsSync(b)).toBe(false)
      s.remove(b)
      s.write(b, "2")
      await run(s.flush)
      expect(fs.readFileSync(b, "utf8")).toBe("2")
      expect(fs.readdirSync(dir).sort()).toEqual(["a.json", "b.json"])
    } finally {
      await run(s.close)
    }
  })

  test("close writes what is still waiting", async () => {
    const dir = tempDir()
    const s = new CheckpointStore(() => {})
    const a = join(dir, "a.json")
    for (let i = 0; i < 20; i++) s.write(a, String(i))
    await run(s.close)
    expect(fs.readFileSync(a, "utf8")).toBe("19")
    // Closed, it writes in place.
    s.write(a, "x")
    expect(fs.readFileSync(a, "utf8")).toBe("x")
    await run(s.flush)
  })

  test("a failed write is not waited for forever", async () => {
    const s = new CheckpointStore(() => {})
    try {
      s.write(join(tempDir(), "missing", "a.json"), "x")
      await run(s.flush)
    } finally {
      await run(s.close)
    }
  })
})
