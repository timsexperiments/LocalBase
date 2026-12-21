// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Where a run's checkpoints are written (internal/gateway/runs/store.go). Go writes a checkpoint on
 * the run's own goroutine, so its fsync holds up that run alone. Here a checkpoint is handed to a
 * worker thread (storeWorker.ts) that writes it with safefile.writePrivateAtomic, so the gateway's
 * thread, which serves every other request and stream, never waits for the disk.
 *
 * Writes to one file keep their order, and only the newest waiting state of a file is written: a
 * checkpoint asked for while the previous one is still being written replaces any other that waits,
 * and a removal waits for the write in progress and then wins. flush waits until nothing is waiting.
 * If the thread can't be had, a checkpoint is written in place, as before.
 */
import * as fs from "node:fs"
import { Worker } from "node:worker_threads"
import { Cause, Deferred, Effect, Exit } from "effect"
import { UnsafeFileError, writePrivateAtomic } from "../../safefile/safefile.ts"

/** What the writer's thread is sent: one checkpoint. */
export interface WriteRequest {
  readonly path: string
  readonly text: string
}

/** What it answers once that checkpoint is written, or failed: refused for a write safefile refused. */
export interface WriteDone {
  readonly path: string
  readonly refused?: { readonly problem: string; readonly message: string }
}

type Next = { readonly kind: "write"; readonly text: string } | { readonly kind: "remove" }

interface Slot {
  /** The checkpoint being written. */
  writing: string
  /** What to do with the file once that is done. */
  next: Next | undefined
}

/**
 * The worker's module. Run from source, it sits beside this file; in the compiled binary (`bun build
 * --compile`, which is given it as an entry point) it is at its path under src/.
 */
const workerURL: string | URL = import.meta.url.includes("/$bunfs/")
  ? "./gateway/runs/storeWorker.ts"
  : new URL("./storeWorker.ts", import.meta.url)

const removeFile = (path: string): void => {
  try {
    fs.rmSync(path, { force: true })
  } catch {
    // as os.Remove: nothing to do about it
  }
}

export class CheckpointStore {
  private worker: Worker | undefined
  /** No thread: it failed to start or stopped. Checkpoints are written in place. */
  private inPlace = false
  /** The files with a write in progress. */
  private readonly slots = new Map<string, Slot>()
  private idle: Deferred.Deferred<void> | undefined

  /** refused: told of a write safefile refused, to log it as Go's WarnRefusedWrite does. */
  constructor(private readonly refused: (e: UnsafeFileError) => void) {}

  /** write: replaces path with text, soon. */
  write(path: string, text: string): void {
    const slot = this.slots.get(path)
    if (slot !== undefined) {
      slot.next = { kind: "write", text }
      return
    }
    const worker = this.thread()
    if (worker === undefined) return this.writeInPlace(path, text)
    this.slots.set(path, { writing: text, next: undefined })
    worker.postMessage({ path, text } satisfies WriteRequest)
  }

  /** remove: deletes path, after a write of it in progress. */
  remove(path: string): void {
    const slot = this.slots.get(path)
    if (slot !== undefined) slot.next = { kind: "remove" }
    else removeFile(path)
  }

  /** flush: waits until every checkpoint asked for is written (or failed). */
  get flush(): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.slots.size === 0) return Effect.void
      this.idle ??= Deferred.makeUnsafe<void>()
      return Deferred.await(this.idle)
    })
  }

  /** close: stops the thread, and writes in place what it had not written yet. */
  get close(): Effect.Effect<void> {
    return Effect.promise(async () => {
      const worker = this.worker
      this.worker = undefined
      this.inPlace = true
      if (worker !== undefined) await worker.terminate()
      this.settleInPlace()
    })
  }

  private thread(): Worker | undefined {
    if (this.worker !== undefined || this.inPlace) return this.worker
    try {
      const worker = new Worker(workerURL)
      worker.unref() // A write in progress does not keep the process up; close and flush are what wait.
      worker.on("message", (done: WriteDone) => this.done(done))
      worker.on("error", () => this.lost(worker))
      worker.on("exit", () => this.lost(worker))
      this.worker = worker
    } catch {
      this.inPlace = true
    }
    return this.worker
  }

  private done(done: WriteDone): void {
    if (done.refused !== undefined) {
      this.refused(new UnsafeFileError({ path: done.path, ...done.refused }))
    }
    const slot = this.slots.get(done.path)
    if (slot === undefined) return
    const next = slot.next
    slot.next = undefined
    if (next?.kind === "write" && this.worker !== undefined) {
      slot.writing = next.text
      this.worker.postMessage({ path: done.path, text: next.text } satisfies WriteRequest)
      return
    }
    this.slots.delete(done.path)
    if (next?.kind === "write") this.writeInPlace(done.path, next.text)
    else if (next?.kind === "remove") removeFile(done.path)
    this.settled()
  }

  /** The thread failed or stopped: what it was writing, and what waited, is written in place. */
  private lost(worker: Worker): void {
    if (this.worker !== worker) return
    this.worker = undefined
    this.inPlace = true
    this.settleInPlace()
  }

  private settleInPlace(): void {
    const slots = [...this.slots]
    this.slots.clear()
    for (const [path, slot] of slots) {
      const next = slot.next ?? { kind: "write", text: slot.writing }
      if (next.kind === "write") this.writeInPlace(path, next.text)
      else removeFile(path)
    }
    this.settled()
  }

  private settled(): void {
    if (this.slots.size > 0 || this.idle === undefined) return
    Deferred.doneUnsafe(this.idle, Exit.void)
    this.idle = undefined
  }

  private writeInPlace(path: string, text: string): void {
    const exit = Effect.runSyncExit(writePrivateAtomic(path, text))
    if (Exit.isFailure(exit)) {
      const e = Cause.squash(exit.cause)
      if (e instanceof UnsafeFileError) this.refused(e)
    }
  }
}
