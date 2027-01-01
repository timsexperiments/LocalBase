// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The checkpoint file each run keeps, for a restarted gateway to report. */
import * as fs from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { utf8Text } from "../httpx/encode.ts"
import { LeftFiles } from "./leftFiles.ts"
import { decodeRecord, encodeRecord } from "./record.ts"
import { Run } from "./run.ts"
import { CheckpointStore } from "./store.ts"

export interface RestoredRun {
  readonly run: Run
  readonly bytes: number
}

const EXTENSION = ".json"

export class Checkpoints {
  private readonly store = new CheckpointStore()
  private readonly left = new LeftFiles(this.store)

  /** dir "" keeps no checkpoints. */
  constructor(
    readonly dir: string,
    private readonly now: () => number
  ) {}

  path(id: string): string {
    return join(this.dir, id + EXTENSION)
  }

  /** Writes the run's state, output included, soon. */
  save(r: Run): void {
    if (this.dir === "") return
    const text = encodeRecord({ ...r, events: r.restored ? r.events : r.eventList.length }, r.output)
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    } catch {
      return
    }
    this.store.write(this.path(r.id), text)
    r.saved = this.now()
  }

  remove(id: string): void {
    if (this.dir !== "") this.store.remove(this.path(id))
  }

  /** The files a previous gateway left. */
  names(): ReadonlyArray<string> {
    if (this.dir === "") return []
    try {
      return fs.readdirSync(this.dir)
    } catch {
      return []
    }
  }

  /** Reads one of {@link names} back. A file that was read and is not a run's checkpoint is deleted. */
  restore(name: string): Effect.Effect<RestoredRun | undefined> {
    const path = join(this.dir, name)
    return this.left.read(path, this.now()).pipe(
      Effect.map((bytes) => {
        if (bytes === undefined) return undefined
        const decoded = decodeRecord(utf8Text(bytes))
        if (
          decoded === undefined ||
          !decoded.record.id.startsWith("run_") ||
          decoded.record.id + EXTENSION !== name ||
          decoded.record.owner === ""
        ) {
          this.store.remove(path)
          return undefined
        }
        return { run: Run.restored(decoded.record, decoded.output), bytes: bytes.length }
      })
    )
  }

  /** Removes the files {@link restore} couldn't read that were written before a time. */
  sweepUnread(before: number): void {
    this.left.sweep(before)
  }

  /** Says that some files couldn't be read, if so. */
  get warnUnread(): Effect.Effect<void> {
    return this.left.warn("run.unreadable", "Some of the kept runs can't be read.")
  }

  /** Waits until every checkpoint asked for is written (or failed). */
  get flush(): Effect.Effect<void> {
    return this.store.flush
  }

  get close(): Effect.Effect<void> {
    return this.store.close
  }
}
