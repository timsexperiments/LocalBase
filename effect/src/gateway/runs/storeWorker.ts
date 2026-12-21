// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The checkpoint writer's thread (store.ts): writes each checkpoint it is sent with
 * safefile.writePrivateAtomic (fsync, F_FULLFSYNC on macOS, rename) and says when it is done, so the
 * gateway's own thread never waits for a disk. Go writes a run's checkpoint on that run's goroutine.
 */
import { parentPort } from "node:worker_threads"
import { Cause, Effect, Exit } from "effect"
import { UnsafeFileError, writePrivateAtomic } from "../../safefile/safefile.ts"
import type { WriteDone, WriteRequest } from "./store.ts"

const port = parentPort
port?.on("message", (request: WriteRequest) => {
  const exit = Effect.runSyncExit(writePrivateAtomic(request.path, request.text))
  let done: WriteDone = { path: request.path }
  if (Exit.isFailure(exit)) {
    const e = Cause.squash(exit.cause)
    if (e instanceof UnsafeFileError) done = { path: request.path, refused: { problem: e.problem, message: e.message } }
  }
  port.postMessage(done)
})
