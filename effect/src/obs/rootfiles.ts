// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What would stop the gateway: an unsafe log, stderr capture or checkpoint path, or one of their
 * directories that is not this user's real directory (internal/obs/rootfiles.go). And the record of
 * a refusal to start, so a service manager's retries log each cause once and doctor can say how long
 * it has gone on.
 */
import { privatePath } from "../windows/access.ts"
import { Effect } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { checkOwnedRegular, readOwnedRegular, UnsafeFileError, writePrivateAtomic } from "../safefile/safefile.ts"
import { Handler, LevelError, LevelInfo } from "./handler.ts"
import { marshal } from "./json.ts"
import { Sink } from "./sink.ts"
import { stderrPaths } from "./stderr.ts"
import { rfc3339 } from "../shared/time.ts"

/** filepath.Glob(dir/prefix*suffix): sorted, nothing for a missing directory. */
const glob = (dir: string, prefix: string, suffix: string): Array<string> => {
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => n.startsWith(prefix) && n.endsWith(suffix) && n.length >= prefix.length + suffix.length)
      .sort()
      .map((n) => join(dir, n))
  } catch {
    return []
  }
}

/** Finds what would stop the gateway. It changes nothing, so doctor reports it without starting anything. */
export const checkRootFiles = Effect.fn("obs.checkRootFiles")(function* (rootDir: string) {
  const out: Array<UnsafeFileError> = []
  const checkDir = (dir: string): boolean => {
    let info: fs.Stats
    try {
      info = fs.lstatSync(dir)
    } catch {
      return false
    }
    const problem = info.isSymbolicLink()
      ? "it is a symbolic link"
      : !info.isDirectory()
        ? "it is not a directory"
        : (process.platform === "win32" ? !privatePath(dir) : info.uid !== (process.getuid?.() ?? -1))
          ? "another user owns it"
          : undefined
    if (problem !== undefined) {
      out.push(UnsafeFileError.make(dir, problem))
      return false
    }
    return true
  }
  const checkFile = (path: string) =>
    checkOwnedRegular(path).pipe(
      Effect.catchTag("UnsafeFileError", (e) => Effect.sync(() => void out.push(e))),
      Effect.ignore
    )
  const logs = join(rootDir, "logs")
  if (checkDir(logs)) {
    for (const p of [...glob(logs, "events", ".jsonl"), ...glob(logs, "audit", ".jsonl")]) yield* checkFile(p)
    yield* checkFile(join(logs, "events.jsonl"))
    const [active, archive] = stderrPaths(rootDir)
    yield* checkFile(active)
    yield* checkFile(archive)
  }
  const runs = join(rootDir, "runs")
  if (checkDir(runs)) for (const p of glob(runs, "", ".json")) yield* checkFile(p)
  const runtimeDir = join(rootDir, "runtime")
  if (checkDir(runtimeDir)) {
    yield* checkFile(join(runtimeDir, "model-operations.json"))
    yield* checkFile(startRefusalPath(rootDir))
  }
  // A glob and the explicit path can name one file twice.
  const seen = new Set<string>()
  return out.filter((e) => (seen.has(e.path) ? false : (seen.add(e.path), true)))
})

/** Why the gateway refused to start, and since when. */
export interface StartRefusal {
  readonly path: string
  readonly problem: string
  readonly since: string
}

export const startRefusalPath = (rootDir: string): string => join(rootDir, "runtime", "start-refusal.json")

/** The recorded refusal, or undefined. */
export const startRefusal = Effect.fn("obs.startRefusal")(function* (rootDir: string) {
  const bytes = yield* readOwnedRegular(startRefusalPath(rootDir)).pipe(Effect.option)
  if (bytes._tag === "None") return undefined
  let v: unknown
  try {
    v = JSON.parse(new TextDecoder().decode(bytes.value))
  } catch {
    return undefined
  }
  return decodeStartRefusal(v)
})

/**
 * Go's case folding of a JSON key, as far as it can meet an ASCII field name: ASCII letters in
 * either case, and the two non-ASCII runes whose fold is an ASCII letter (ſ for s, the Kelvin sign
 * for k). `Path`, `PATH` and `ſince` match; `sınce` (dotless i) does not.
 */
const foldKey = (k: string): string =>
  k
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .replace(/ſ/g, "s")
    .replace(/K/g, "k")

/**
 * json.Unmarshal of a parsed value into Go's startRefusal struct: null leaves it empty, anything but
 * an object fails, keys match the fields exactly or case-insensitively (a later one wins), a null
 * field is skipped, and a field that isn't a string fails the whole decode.
 */
export const decodeStartRefusal = (v: unknown): StartRefusal | undefined => {
  const out = { path: "", problem: "", since: "" }
  if (v === null) return out
  if (typeof v !== "object" || Array.isArray(v)) return undefined
  let ok = true
  for (const [key, value] of Object.entries(v)) {
    const field = foldKey(key)
    if (field !== "path" && field !== "problem" && field !== "since") continue
    if (value === null) continue
    if (typeof value !== "string") ok = false
    else out[field] = value
  }
  return ok ? out : undefined
}

/**
 * Notes a refusal and reports whether it is new: the first for this file and problem since the
 * gateway last started. If it can't be recorded it counts as new, so the cause is still reported.
 */
export const recordStartRefusal = Effect.fn("obs.recordStartRefusal")(function* (
  rootDir: string,
  cause: UnsafeFileError,
  now: Date
) {
  const prior = yield* startRefusal(rootDir)
  if (prior !== undefined && prior.path === cause.path && prior.problem === cause.problem) return false
  const data = marshal({ path: cause.path, problem: cause.problem, since: rfc3339(now) })
  const dir = dirname(startRefusalPath(rootDir))
  const info = () => {
    try {
      return fs.lstatSync(dir)
    } catch {
      return undefined
    }
  }
  if (info() === undefined) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 }) // a first start refused before anything made it; checked next
    } catch {
      // checked next
    }
  }
  if (info()?.isDirectory() === true) {
    yield* writePrivateAtomic(startRefusalPath(rootDir), data).pipe(Effect.ignore) // a note for doctor
  }
  return true
})

/** For a gateway that got past the check. */
export const clearStartRefusal = (rootDir: string): Effect.Effect<void> =>
  Effect.sync(() => fs.rmSync(startRefusalPath(rootDir), { force: true })).pipe(Effect.ignore)

/**
 * Writes the event if the log itself is safe to open. If the log is the unsafe file, the refusal on
 * stderr is all there is.
 */
export const logStartRefusal = (_rootDir: string, logsDir: string, cause: UnsafeFileError): Effect.Effect<void> =>
  Effect.sync(() => {
    let sink: Sink
    try {
      sink = Sink.openSync(logsDir)
    } catch {
      return
    }
    try {
      new Handler(sink, LevelInfo).log(
        LevelError,
        "The gateway refused to start: " + cause.message,
        ["event", "gateway.start-refused"],
        ["category", "runtime"],
        ["path", cause.path],
        ["problem", cause.problem]
      )
    } finally {
      sink.close()
    }
  })
