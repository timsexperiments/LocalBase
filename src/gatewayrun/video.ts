// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The video job manager over the video runtime. Jobs live under `<root>/tmp/video-jobs`. */
import { Effect } from "effect"
import { join, resolve } from "node:path"
import { environment, valueOf } from "../conf/environment.ts"
import type { Root } from "../root/root.ts"
import { ensureBinary } from "../runtime/binaries.ts"
import type { Service } from "../runtime/service.ts"
import { Converter } from "../video/convert.ts"
import { Manager as VideoManager } from "../video/jobs.ts"
import { Client as VideoClient } from "../video/sdclient.ts"

/** The job manager, or undefined when it can't be made. */
export const newVideoJobs = (svc: Service, r: Root) =>
  Effect.gen(function* () {
    const unavailable = (err: unknown) =>
      Effect.logWarning("Video jobs are unavailable: " + (err instanceof Error ? err.message : String(err))).pipe(
        Effect.annotateLogs({ event: "video.unavailable", category: "runtime", runtime: "video" }),
        Effect.as(undefined)
      )
    const client = yield* Effect.result(VideoClient.make(svc.baseUrl() + "/", svc.headers))
    if (client._tag === "Failure") return yield* unavailable(client.failure)
    const conv = yield* Converter.make({
      ensure: Effect.flatMap(valueOf(environment.ffmpeg), (own) => {
        // Absolute: the converter runs it from the job's directory.
        if (own !== "") return Effect.succeed(resolve(own))
        return ensureBinary(r.runtimesDir, "ffmpeg").pipe(
          Effect.map((bin) => resolve(bin)),
          Effect.mapError((e) => (e instanceof Error ? e : new Error(String(e))))
        )
      })
    })
    const jobs = yield* Effect.result(
      VideoManager.make({
        backend: client.success,
        tempDir: join(r.dir, "tmp"),
        prepare: (m, dir, max) => conv.prepare(m, dir, max),
        onContainmentFailure: () =>
          Effect.logError("A local video job could not be contained.").pipe(
            Effect.annotateLogs({
              event: "video.job-containment-failed",
              category: "runtime",
              component: "video-job-manager",
              runtime: "video",
              error_type: "VideoContainmentFailure",
              error: "A local video job could not be contained."
            })
          )
      })
    )
    if (jobs._tag === "Failure") return yield* unavailable(jobs.failure)
    return jobs.success
  })
