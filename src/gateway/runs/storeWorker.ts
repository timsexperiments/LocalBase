// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The checkpoint writer's thread (store.ts): writes each checkpoint durably and says when it is done.
 */
import { parentPort } from "node:worker_threads"
import { writeCheckpoint, type WriteDone, type WriteRequest } from "./store.ts"

const port = parentPort
port?.on("message", (request: WriteRequest) => {
  writeCheckpoint(request)
  port.postMessage({ path: request.path } satisfies WriteDone)
})
