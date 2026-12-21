// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The managed macOS gateway's stderr goes to one private, size-bounded file (#357): launchd never
 * rotates job output (internal/obs/stderr.go).
 */
import { Effect } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { FileSystemError, isNotExist, openOwnedRegularScoped } from "../safefile/safefile.ts"
import { goRename } from "./sink.ts"

export const MAX_SERVICE_STDERR = 1 << 20

export const stderrPaths = (rootDir: string): readonly [active: string, archive: string] => {
  const dir = join(rootDir, "logs")
  return [join(dir, "service-stderr.log"), join(dir, "service-stderr.log.1")]
}

const sys = <A>(path: string, f: () => A) => Effect.try({ try: f, catch: (e) => FileSystemError.from(path, e) })

/**
 * Moves the newest 1 MiB of an oversized capture to the .1 archive and truncates the active file
 * in place (launchd holds it open and appends from zero).
 */
export const boundServiceStderr = Effect.fn("obs.boundServiceStderr")(function* (rootDir: string) {
  const [active, archive] = stderrPaths(rootDir)
  const opened = yield* openOwnedRegularScoped(active, fs.constants.O_RDWR).pipe(
    Effect.map((fd) => fd as number | undefined),
    Effect.catchIf(isNotExist, () => Effect.succeed(undefined))
  )
  if (opened === undefined) return
  const fd = opened
  const size = yield* sys(active, () => fs.fstatSync(fd).size)
  if (size <= MAX_SERVICE_STDERR) return
  const tail = new Uint8Array(MAX_SERVICE_STDERR)
  yield* sys(active, () => {
    let n = 0
    while (n < tail.length) {
      const r = fs.readSync(fd, tail, n, tail.length - n, size - MAX_SERVICE_STDERR + n)
      if (r === 0) throw new Error("EOF")
      n += r
    }
  })
  const tmp = join(dirname(active), `.service-stderr.${crypto.randomUUID()}.tmp`)
  yield* sys(tmp, () => fs.writeFileSync(tmp, tail, { mode: 0o600 }))
  yield* sys(archive, () => goRename(tmp, archive)).pipe(
    Effect.tapError(() => Effect.sync(() => fs.rmSync(tmp, { force: true })))
  )
  yield* sys(active, () => fs.ftruncateSync(fd, 0))
}, Effect.scoped)

/** The captured stderr, described without its contents. */
export interface StderrSummary {
  readonly path: string
  readonly bytes: number
  readonly modifiedAt: string
  readonly archiveBytes: number
}

const lstatRegular = (p: string): fs.Stats | undefined => {
  try {
    const st = fs.lstatSync(p)
    return st.isFile() ? st : undefined
  } catch {
    return undefined
  }
}

/** Undefined when nothing was captured. A link is never followed. */
export const inspectServiceStderr = (rootDir: string): StderrSummary | undefined => {
  const [active, archive] = stderrPaths(rootDir)
  const a = lstatRegular(active)
  const b = lstatRegular(archive)
  const bytes = a?.size ?? 0
  const archiveBytes = b?.size ?? 0
  if (bytes === 0 && archiveBytes === 0) return undefined
  const mod = bytes > 0 ? a : b
  return { path: active, bytes, modifiedAt: (mod?.mtime ?? new Date(0)).toISOString(), archiveBytes }
}
