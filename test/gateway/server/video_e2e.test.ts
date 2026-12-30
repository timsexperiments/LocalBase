// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Video jobs end to end through the gateway, on the fake sd-server and a fake converter. */
import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { GIB } from "../../../src/memory/estimate.ts"
import type { HostProvider } from "../../../src/memory/host.ts"
import { videoTarget } from "../../../src/runtime/video.ts"
import { Converter } from "../../../src/video/convert.ts"
import { Manager as VideoManager } from "../../../src/video/jobs.ts"
import { Client as VideoClient } from "../../../src/video/sdclient.ts"
import { noticeExitsLate } from "../../effects.ts"
import { run } from "../../runtime/llmtest.ts"
import { newGateway, waitFor } from "../gatewaytest.ts"
import { fakeService } from "./media.ts"
import { counted, usageOf } from "./usagetest.ts"

const VIDEO_MODEL = "wan2.1-t2v-1.3b-q8_0"
const VIDEOS = "/v1/videos"

/** Reports the frame count the fake backend's AVI carries and writes a small MP4. */
const FAKE_FFMPEG = `#!/bin/bash
out="\${!#}"; in=""; prev=""
for a in "$@"; do [ "$prev" = "-i" ] && in="$a"; prev="$a"; done
frames=$(LC_ALL=C grep -ao 'frames=[0-9]*' "$in" | head -1 | cut -d= -f2)
printf '\\x00\\x00\\x00\\x20ftypisom\\x00\\x00\\x02\\x00isomiso2avc1mp41fake-mp4-payload' > "$out"
printf 'frame=%s\\nprogress=end\\n' "$frames"
`

const closing: Array<() => Promise<unknown>> = []
afterEach(async () => {
  delete process.env["GGML_FAKE_VIDEO_LOG"]
  for (const close of closing.splice(0)) await close()
})

const videoGateway = async (host?: HostProvider) => {
  let jobs: VideoManager | undefined
  let loaded = () => ""
  let pid = () => 0
  const g = await newGateway({
    noAuth: true,
    noModel: true,
    countUsage: true,
    ...(host === undefined ? {} : { host }),
    configure: async (env) => {
      const svc = await fakeService(env, "video", VIDEO_MODEL)
      const { dir } = env.root
      process.env["GGML_FAKE_VIDEO_LOG"] = join(dir, "bodies.jsonl")
      const ffmpeg = join(dir, "ffmpeg")
      fs.writeFileSync(ffmpeg, FAKE_FFMPEG, { mode: 0o700 })
      const converter = await run(Converter.make({ ensure: Effect.succeed(ffmpeg) }))
      const manager = await run(
        VideoManager.make({
          backend: await run(VideoClient.make(svc.baseUrl() + "/", svc.headers)),
          tempDir: join(dir, "tmp"),
          prepare: (media, d, max) => converter.prepare(media, d, max),
          pollIntervalMs: 20
        })
      )
      jobs = manager
      loaded = () => svc.running()
      pid = () => svc.runningPid()
      closing.push(async () => {
        await Effect.runPromise(manager.shutdown().pipe(Effect.ignore))
        await Effect.runPromise(svc.close())
      })
      return { video: svc, videoJobs: manager }
    }
  })
  const request = (prompt: string, extra = {}) => ({
    model: VIDEO_MODEL,
    prompt,
    width: 320,
    height: 320,
    frames: 33,
    fps: 16,
    input: { kind: "text" },
    ...extra
  })
  const create = async (prompt: string): Promise<string> => {
    const r = await g.post(VIDEOS, request(prompt))
    expect([r.status, r.json]).toMatchObject([202, { status: "queued", object: "localbase.video.job" }])
    return r.json.id
  }
  const reached = async (id: string, done: (status: string) => boolean) => {
    let { json } = await g.send("GET", `${VIDEOS}/${id}`)
    await waitFor(20_000, async () => done((json = (await g.send("GET", `${VIDEOS}/${id}`)).json).status))
    return json
  }
  return {
    g,
    jobs: jobs!,
    loaded,
    pid: () => pid(),
    request,
    create,
    generating: (id: string) => reached(id, (s) => s === "in_progress"),
    finished: (id: string) => reached(id, (s) => s !== "queued" && s !== "in_progress"),
    sent: () => JSON.parse(fs.readFileSync(join(g.root.dir, "bodies.jsonl"), "utf8").split("\n")[0]!)
  }
}

const runsHere = videoTarget({ unified: true, systemCapacity: 0, gpuWorkingSetBytes: 0 }) !== undefined

describe.skipIf(!runsHere)("a video job", () => {
  test("fails when the backend crashes, and the next one starts it again", async () => {
    noticeExitsLate(300)
    const v = await videoGateway()
    const id = await v.create("fake:slow")
    await v.generating(id)
    process.kill(v.pid(), "SIGKILL")
    expect(await v.finished(id)).toMatchObject({ status: "failed" })
    expect(await v.finished(await v.create("a red fox in the snow"))).toMatchObject({ status: "completed" })
  })

  test("is accepted, made, served privately, counted once and deleted", async () => {
    const v = await videoGateway()
    let id = ""
    const make = async () => {
      id = await v.create("a red fox in the snow")
      const done = await v.finished(id)
      expect(done).toMatchObject({ status: "completed", content_type: "video/mp4", frames: 33, fps: 16 })
      const content = await v.g.fetch(`${VIDEOS}/${id}/content`)
      const bytes = Buffer.from(await content.arrayBuffer())
      expect([bytes.length, bytes.subarray(4, 8).toString()]).toEqual([done.bytes, "ftyp"])
      expect(Object.fromEntries(content.headers)).toMatchObject({
        "content-type": "video/mp4",
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff"
      })
    }
    expect(await counted(v.g, "", make)).toEqual([1, 0, 0, 0])
    const [group] = (await usageOf(v.g)).groups
    expect([group?.model, group?.route]).toEqual([VIDEO_MODEL, "video"])
    expect(v.sent()).toMatchObject({
      prompt: "a red fox in the snow",
      width: 320,
      video_frames: 33,
      fps: 16,
      output_format: "avi",
      sample_params: { sample_method: "euler" }
    })
    expect((await v.g.send("DELETE", `${VIDEOS}/${id}`)).status).toBe(204)
    const gone = await v.g.send("GET", `${VIDEOS}/${id}/content`)
    expect([gone.status, gone.error.code]).toEqual([404, "video_job_not_found"])
  }, 30_000)

  test("runs alone, and a cancel stops its backend", async () => {
    const v = await videoGateway()
    const id = await v.create("fake:slow")
    await v.generating(id)
    const busy = await v.g.post(VIDEOS, v.request("another"))
    expect([busy.status, busy.error.code, busy.headers.get("retry-after")]).toEqual([429, "video_job_busy", "1"])
    const cancelled = await v.g.post(`${VIDEOS}/${id}/cancel`, "")
    expect([cancelled.status, cancelled.json.cancellation_reason, v.loaded()]).toEqual([200, "cancelled", ""])
  }, 30_000)

  test("fails with a code when its backend does, or memory runs out", async () => {
    const v = await videoGateway()
    const failed = await v.finished(await v.create("fake:fail"))
    expect([failed.status, failed.error.code]).toEqual(["failed", "video_generation_failed"])
    const id = await v.create("fake:slow")
    await v.generating(id)
    await Effect.runPromise(v.jobs.failActiveForMemoryPressure())
    const pressed = await v.finished(id)
    expect([pressed.status, pressed.error.code]).toEqual(["failed", "insufficient_memory"])
    expect(pressed.error.message).toContain("under memory pressure")

    const tiny = await videoGateway({
      topology: () => ({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 1 << 20 }),
      snapshot: Effect.succeed({ available: 60 * GIB, pressure: "normal" }),
      footprint: () => Effect.succeed(undefined)
    })
    const tooLarge = await tiny.finished(await tiny.create("a lighthouse"))
    expect([tooLarge.status, tooLarge.error.code, tiny.loaded()]).toEqual(["failed", "insufficient_memory", ""])
  }, 30_000)

  test("is never started by a request that can't be met", async () => {
    const { g, request } = await videoGateway()
    const size = await g.post(VIDEOS, request("p", { width: 336 }))
    expect([size.status, size.error.message]).toEqual([400, expect.stringContaining("accepts exactly 320x320")])
    const model = await g.post(VIDEOS, request("p", { model: "wan9-nope" }))
    expect([model.status, model.error.code]).toEqual([404, "model_not_found"])
    const missing = await g.send("GET", `${VIDEOS}/6f1c2c3e-8a7b-4c1d-9e2f-0123456789ab`)
    expect([missing.status, missing.error.code]).toEqual([404, "video_job_not_found"])
    expect((await g.send("GET", `${VIDEOS}/not-a-job`)).status).toBe(404)
  })

  test("is what the AI SDK's video generation asks for", async () => {
    const { g } = await videoGateway()
    const { experimental_generateVideo } = await import("ai")
    const { localBaseVideo } = await import("../../../src/sdk/video.ts")
    const model = localBaseVideo(VIDEO_MODEL, { baseURL: g.url + "/v1", apiKey: "local-test" })
    const { video } = await experimental_generateVideo({ model, prompt: "a red fox", maxRetries: 0 })
    expect(video.mediaType).toBe("video/mp4")
    expect(new TextDecoder().decode(video.uint8Array.slice(4, 8))).toBe("ftyp")
  }, 30_000)
})
