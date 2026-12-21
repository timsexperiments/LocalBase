// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Temporary directories, captured stderr and a nearly full log, for the obs tests. */
import { expect } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Handler, LevelInfo } from "../../src/obs/handler.ts"
import { ROTATE_BYTES, Sink } from "../../src/obs/sink.ts"
import { UnsafeFileError } from "../../src/safefile/safefile.ts"

const dirs: Array<string> = []
const restore: Array<() => void> = []
/** Each test file runs this afterAll: directory modes back, then the directories gone. */
export const cleanup = (): void => {
  for (const r of restore.splice(0)) {
    try {
      r()
    } catch {
      // already gone
    }
  }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
}

export const tempDir = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-obs-")))
  dirs.push(d)
  return d
}

/** Text written to a sink's complaints (stderr). */
export class Captured {
  private chunks: Array<string> = []
  write(chunk: string | Uint8Array): void {
    this.chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
  }
  toString(): string {
    return this.chunks.join("")
  }
  get length(): number {
    return this.toString().length
  }
}

/** A sink in a fresh logs directory, its complaints captured. */
export const failingSink = (): { readonly s: Sink; readonly complaints: Captured } => {
  const s = Sink.openSync(join(tempDir(), "logs"))
  const complaints = new Captured()
  s.complaints = complaints
  restore.push(() => void s.close())
  return { s, complaints }
}

/** Grows the active log (sparsely) to just under the rotation size. */
export const nearFull = (s: Sink, room: number): void => {
  fs.truncateSync(s.path(), ROTATE_BYTES - room)
  s.size = ROTATE_BYTES - room
}

/** Makes the active file impossible to move: a read-only directory. */
export const stopRotation = (s: Sink): void => {
  fs.chmodSync(s.dir, 0o500)
  restore.unshift(() => fs.chmodSync(s.dir, 0o700))
}

export const isRoot = (process.getuid?.() ?? 1) === 0

export const size = (path: string): number => fs.statSync(path).size

export const perm = (path: string): number => fs.statSync(path).mode & 0o777

export const read = (path: string): string => {
  try {
    return fs.readFileSync(path, "utf8")
  } catch {
    return ""
  }
}

export const count = (s: string, sub: string): number => s.split(sub).length - 1

/** One event through a handler, as slog's Logger.Info. */
export const info = (s: Sink, message: string, ...attrs: Array<readonly [string, unknown]>): void =>
  new Handler(s, LevelInfo).log(LevelInfo, message, ...attrs)

/** A file outside the root that a planted link points at. */
export const victim = (): { readonly path: string; readonly content: string } => {
  const path = join(tempDir(), "victim")
  const content = "someone's own file\n"
  fs.writeFileSync(path, content, { mode: 0o644 })
  fs.chmodSync(path, 0o644)
  return { path, content }
}

export const victimUntouched = (v: { readonly path: string; readonly content: string }): void => {
  expect(fs.readFileSync(v.path, "utf8")).toBe(v.content)
  expect(perm(v.path)).toBe(0o644)
}

export const wantUnsafe = (err: unknown, problem: string): void => {
  expect(err).toBeInstanceOf(UnsafeFileError)
  expect((err as UnsafeFileError).problem).toContain(problem)
}

export const runOk = <A, E>(e: Effect.Effect<A, E>): A => Effect.runSync(e)

export const runFail = <A, E>(e: Effect.Effect<A, E>): E => {
  const r = Effect.runSync(Effect.result(e))
  if (r._tag === "Success") throw new Error("succeeded")
  return r.failure
}
