// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Logs in temporary directories, full or stuck as a test needs, and what they complained of. */
import { expect } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { Handler, LevelInfo } from "../../src/obs/handler.ts"
import { ROTATE_BYTES, Sink } from "../../src/obs/sink.ts"
import { cleanupStack } from "../fixture.ts"

const undo = cleanupStack()
/** Each test file runs this afterAll. */
export const cleanup = undo.run

export const tempDir = (): string => undo.dir("lb-obs-")

/** What was written to stderr, or its mirror. */
export class Captured {
  text = ""
  write(chunk: string | Uint8Array): void {
    this.text += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
  }
}

/** A log in a new directory, or beside another's, with what it complains of captured. */
export const openLog = (dir = join(tempDir(), "logs")) => {
  const s = Sink.openSync(dir)
  const complaints = new Captured()
  s.complaints = complaints
  undo.add(() => s.close())
  return { s, dir, complaints }
}

/** Grows a log, sparsely, to leave this much room before it rotates. */
export const leaveRoom = (log: { path(): string; size: number }, room: number): void => {
  fs.truncateSync(log.path(), ROTATE_BYTES - room)
  log.size = ROTATE_BYTES - room
}

/** Makes a log's files impossible to move, until `free` runs. */
export const stick = (s: Sink): { readonly free: () => void } => {
  const free = () => fs.chmodSync(s.dir, 0o700)
  fs.chmodSync(s.dir, 0o500)
  undo.add(free)
  return { free }
}

export const isRoot = (process.getuid?.() ?? 1) === 0

export const size = (path: string): number => fs.statSync(path).size

export const perm = (path: string): number => fs.statSync(path).mode & 0o777

/** A file's text, or "" for one that isn't there. */
export const read = (path: string): string => (fs.existsSync(path) ? fs.readFileSync(path, "utf8") : "")

export const count = (s: string, sub: string): number => s.split(sub).length - 1

export const info = (s: Sink, message: string, ...attrs: Array<readonly [string, unknown]>): void =>
  new Handler(s, LevelInfo).log(LevelInfo, message, ...attrs)

/** A file of someone else's that a planted link points at. */
export const outsider = () => {
  const path = join(tempDir(), "outsider")
  const content = "someone's own file\n"
  fs.writeFileSync(path, content)
  fs.chmodSync(path, 0o644)
  return {
    path,
    expectUntouched: () => expect([read(path), perm(path)]).toEqual([content, 0o644])
  }
}

/** Runs an effect to its value, or its failure. */
export const outcome = <A, E>(e: Effect.Effect<A, E>): A | E => Effect.runSync(Effect.catch(e, Effect.succeed))
