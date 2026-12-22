// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What one import can cost in disk, time and staging space. */
import { Effect } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { FileSystemError } from "../safefile/safefile.ts"
import { RefusedError } from "./client.ts"
import { type Available, type Plan, stagingDir } from "./plan.ts"

/**
 * Bounds a whole import, however well it progresses. A slow link can take a day over a very large
 * model. A root can set its own (store's import deadline key).
 */
export const IMPORT_DEADLINE_MS = 48 * 60 * 60 * 1000
/** How long an abandoned download is kept for resuming. */
export const STAGING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** Bounds a file whose source does not say how big it is. */
export const MAX_UNKNOWN_SIZE_BYTES = 256 * 2 ** 30
/** Stays free on the volume, so a download cannot stop the database and logs from being written. */
export const FREE_SPACE_RESERVE = 2 * 2 ** 30
/** How often a running download looks at the free space. */
export const FREE_SPACE_EVERY = 64 * 2 ** 20
/** Bounds the files one import can fetch. */
export const MAX_PLAN_FILES = 1024

/** Stable codes for what limits an import. */
export const CODE_NO_SPACE = "import_no_space"
export const CODE_TOO_LARGE = "import_too_large"
export const CODE_TOO_MANY = "import_too_many_files"
export const CODE_CANCELLED = "import_cancelled"
export const CODE_TIMED_OUT = "import_timed_out"

const gib = (n: number): string => `${(n / 2 ** 30).toFixed(1)} GiB`

const noSpace = (need: number, usable: number) =>
  new RefusedError({
    code: CODE_NO_SPACE,
    message: `There is not enough free disk space for this model: it needs ${gib(need)}, and ${gib(Math.max(usable, 0))} can be used.`
  })

/** The space available to an unprivileged user at the deepest existing ancestor of dir. */
export const freeBytes = Effect.fn("acquire.freeBytes")(function* (dir: string) {
  let d = dir
  while (!fs.existsSync(d) && dirname(d) !== d) d = dirname(d)
  const st = yield* Effect.try({ try: () => fs.statfsSync(d), catch: (e) => FileSystemError.from(d, e) })
  return Number(st.bavail) * Number(st.bsize)
})

const size = (path: string): number | undefined => {
  try {
    return fs.statSync(path).size
  } catch {
    return undefined
  }
}

/**
 * Refuses a plan whose files do not fit, by what the source says their sizes are and what is
 * already staged. A size is a claim, so a running download looks again as it goes.
 */
export const checkSpace = Effect.fn("acquire.checkSpace")(function* (rootDir: string, p: Plan) {
  const free = yield* Effect.result((p.available ?? freeBytes)(join(rootDir, "models")))
  if (free._tag === "Failure") return // no way to tell here; a running download looks again
  const staging = stagingDir(rootDir, p)
  let need = 0
  for (const f of p.files) {
    if (f.sizeBytes <= 0) continue
    const have = size(join(staging, f.filename)) ?? size(join(staging, f.filename + ".partial")) ?? 0
    need += Math.max(f.sizeBytes - have, 0)
  }
  const usable = free.success - FREE_SPACE_RESERVE
  if (need > usable) return yield* noSpace(need, usable)
})

const tooLarge = (limit: number, onHost: boolean) =>
  new RefusedError({
    code: CODE_TOO_LARGE,
    message:
      `This source did not say how big the file is, and it passed the ${gib(limit)} limit for that. Nothing was kept.` +
      (onHost
        ? " To allow more, run: local-base configure --import-max-unknown-gib <GiB>"
        : " Whoever runs this LocalBase can raise the limit.")
  })

/** Stops a running download that would cost too much. */
export class Budget {
  /** the source did not say how big the file is */
  readonly unknown: boolean
  limit = MAX_UNKNOWN_SIZE_BYTES
  onHost = false
  nextCheck = 0
  /** how often it looks at the free space */
  every = FREE_SPACE_EVERY
  available: Available = freeBytes

  constructor(
    readonly dir: string,
    expected: number
  ) {
    this.unknown = expected <= 0
  }

  /** Whether done bytes may be written. */
  check(done: number): Effect.Effect<void, RefusedError> {
    return Effect.suspend(() => {
      if (this.unknown && done > this.limit) return Effect.fail(tooLarge(this.limit, this.onHost))
      if (done < this.nextCheck) return Effect.void
      this.nextCheck = done + this.every
      return Effect.result(this.available(this.dir)).pipe(
        Effect.flatMap((free) =>
          free._tag === "Success" && free.success < FREE_SPACE_RESERVE
            ? Effect.fail(noSpace(done, free.success - FREE_SPACE_RESERVE + done))
            : Effect.void
        )
      )
    })
  }
}

/** A plan's own limits, for one of its files. */
export const budgetFor = (p: Plan, dir: string, expected: number): Budget => {
  const b = new Budget(dir, expected)
  if (p.maxUnknownBytes > 0) b.limit = p.maxUnknownBytes
  b.onHost = p.onHost
  if (p.checkEvery > 0) b.every = p.checkEvery
  if (p.available !== undefined) b.available = p.available
  return b
}

/** Discards what a plan has downloaded; a directory that can't be removed is a FileSystemError. */
export const removeStaging = Effect.fn("acquire.removeStaging")(function* (rootDir: string, p: Plan) {
  const dir = stagingDir(rootDir, p)
  yield* Effect.try({
    try: () => fs.rmSync(dir, { recursive: true, force: true }),
    catch: (e) => FileSystemError.from(dir, e)
  })
})

const mtimeMs = (path: string): number | undefined => {
  try {
    return fs.lstatSync(path).mtimeMs
  } catch {
    return undefined
  }
}

/**
 * Removes downloads nothing has touched for a while, except keep. A failed download is kept so it
 * can resume, but not for ever.
 */
export const pruneStaging = Effect.fn("acquire.pruneStaging")(function* (rootDir: string, keep: string) {
  yield* Effect.sync(() => {
    const base = join(rootDir, "models", ".staging")
    let entries: Array<fs.Dirent>
    try {
      entries = fs.readdirSync(base, { withFileTypes: true })
    } catch {
      return
    }
    const cutoff = Date.now() - STAGING_MAX_AGE_MS
    for (const e of entries) {
      const dir = join(base, e.name)
      if (dir === keep || !e.isDirectory()) continue
      const m = mtimeMs(dir)
      if (m === undefined || m > cutoff) continue
      let young = false
      try {
        for (const f of fs.readdirSync(dir)) {
          const fm = mtimeMs(join(dir, f))
          if (fm !== undefined && fm > cutoff) young = true
        }
      } catch {
        // an unreadable directory has nothing young in it that can be seen
      }
      if (young) continue
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // what is left is tried again next time
      }
    }
  })
})
