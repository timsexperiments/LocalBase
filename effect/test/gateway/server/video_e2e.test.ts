// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * video_e2e_test.go: video jobs end to end through the gateway, on the fake sd-server and a fake
 * converter. Also usage_test.go's TestUsageVideoJobCountsOnce, which needs the same gateway.
 */
import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { loadSync } from "../../../src/backends/definition.ts"
import type { Target } from "../../../src/runtime/target.ts"
import { fromSpec } from "../../../src/models/legacy.ts"
import { ModelNotFoundError } from "../../../src/runtime/errors.ts"
import { Service, serviceDeps } from "../../../src/runtime/service.ts"
import { videoTarget } from "../../../src/runtime/video.ts"
import { type Config, emptyConfig } from "../../../src/store/config.ts"
import { Converter } from "../../../src/video/convert.ts"
import { Manager as VideoManager } from "../../../src/video/jobs.ts"
import { Client as VideoClient } from "../../../src/video/sdclient.ts"
import { GIB } from "../../../src/memory/estimate.ts"
import type { HostProvider } from "../../../src/memory/host.ts"
import { ensureFakeBackend } from "../../fixture.ts"
import { controller, freePort, installSparse, run, StepHost } from "../../runtime/llmtest.ts"
import { type Gateway, newGateway } from "../gatewaytest.ts"

const VIDEO_MODEL = "wan2.1-t2v-1.3b-q8_0"
const HOUR = 3_600_000

// It reports the frame count the fake backend's AVI carries and writes a small MP4.
const FAKE_FFMPEG = `#!/bin/bash
out="\${!#}"; in=""; prev=""
for a in "$@"; do [ "$prev" = "-i" ] && in="$a"; prev="$a"; done
frames=$(LC_ALL=C grep -ao 'frames=[0-9]*' "$in" | head -1 | cut -d= -f2)
printf '\\x00\\x00\\x00\\x20ftypisom\\x00\\x00\\x02\\x00isomiso2avc1mp41fake-mp4-payload' > "$out"
printf 'frame=%s\\nprogress=end\\n' "$frames"
`

afterEach(() => {
  delete process.env["FAKE_VIDEO_LOG"]
})

const runsHere = videoTarget({ unified: true, systemCapacity: 0, gpuWorkingSetBytes: 0 }) !== undefined

type Json = Record<string, unknown>

const newVideoGateway = async (host: HostProvider = new StepHost(50)) => {
  const made: {
    svc?: Service
    jobs?: VideoManager
    bodies?: string
  } = {}
  const g = await newGateway({
    noAuth: true,
    noModel: true,
    countUsage: true,
    host,
    configure: async ({ root, store, cat }) => {
      const dir = root.dir
      const spec = cat.byId(VIDEO_MODEL)!
      const modelsDir = root.modelsDir("video")
      fs.mkdirSync(modelsDir, { recursive: true, mode: 0o700 })
      installSparse(modelsDir, spec)
      const m = fromSpec(spec)
      const sd = loadSync("").get("stable-diffusion.cpp-metal")!
      made.bodies = join(dir, "bodies.jsonl")
      process.env["FAKE_VIDEO_LOG"] = made.bodies
      const cfg: Config = { ...emptyConfig(), active: { video: VIDEO_MODEL }, selected: { video: [VIDEO_MODEL] } }
      const svc = await run(
        Service.make(
          serviceDeps({
            modality: "video",
            catalog: cat,
            store,
            memory: controller(host),
            config: () => cfg,
            gate: (id) => {
              if (id !== VIDEO_MODEL) return Effect.fail(new ModelNotFoundError())
              const t: Target = {
                modelId: id,
                model: m,
                variant: m.variants[0],
                backend: sd,
                dir: modelsDir,
                manual: false,
                imported: false
              }
              return Effect.succeed({ target: t })
            },
            modelsDir,
            rootDir: dir,
            host: "127.0.0.1",
            port: await freePort(),
            binaries: { "sd-server": ensureFakeBackend() },
            verify: () => Effect.void
          })
        )
      )
      const ffmpeg = join(dir, "ffmpeg")
      fs.writeFileSync(ffmpeg, FAKE_FFMPEG, { mode: 0o700 })
      const client = await run(VideoClient.make(svc.baseUrl() + "/"))
      const conv = await run(Converter.make({ ensure: Effect.succeed(ffmpeg) }))
      const jobs = await run(
        VideoManager.make({
          backend: client,
          tempDir: join(dir, "tmp"),
          prepare: (media, d, max) => conv.prepare(media, d, max),
          pollIntervalMs: 20
        })
      )
      made.svc = svc
      made.jobs = jobs
      return { video: svc, videoJobs: jobs }
    }
  })
  return { g, svc: made.svc!, jobs: made.jobs!, bodies: made.bodies! }
}

const videoRequest = (prompt: string) =>
  JSON.stringify({
    model: VIDEO_MODEL,
    prompt,
    width: 320,
    height: 320,
    frames: 33,
    fps: 16,
    input: { kind: "text" }
  })

const post = async (g: Gateway, path: string, body: string) => {
  const res = await g.fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body })
  const text = await res.text()
  return { status: res.status, headers: res.headers, body: text }
}

const get = async (g: Gateway, path: string) => {
  const res = await g.fetch(path)
  return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) }
}

const json = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b)) as Json

const create = async (g: Gateway, prompt: string) => {
  const r = await post(g, "/v1/videos", videoRequest(prompt))
  expect(r.status).toBe(202)
  const job = JSON.parse(r.body) as Json
  expect([job["status"], job["object"]]).toEqual(["queued", "localbase.video.job"])
  return String(job["id"])
}

const waitStatus = async (g: Gateway, id: string): Promise<Json> => {
  const end = Date.now() + 20_000
  for (;;) {
    const r = await get(g, "/v1/videos/" + id)
    expect(r.status).toBe(200)
    const job = json(r.bytes)
    if (job["status"] !== "queued" && job["status"] !== "in_progress") return job
    if (Date.now() > end) throw new Error(`job still ${String(job["status"])}`)
    await new Promise((res) => setTimeout(res, 25))
  }
}

const waitGenerating = async (g: Gateway, id: string) => {
  const end = Date.now() + 20_000
  for (;;) {
    const r = await get(g, "/v1/videos/" + id)
    if (new TextDecoder().decode(r.bytes).includes(`"in_progress"`)) return
    if (Date.now() > end) throw new Error("job never generated")
    await new Promise((res) => setTimeout(res, 25))
  }
}

test.skipIf(!runsHere)(
  "a video job's life",
  async () => {
    const { g, svc, jobs, bodies } = await newVideoGateway()
    const id = await create(g, "a red fox in the snow")
    const done = await waitStatus(g, id)
    expect([done["status"], done["content_type"], done["frames"], done["fps"]]).toEqual([
      "completed",
      "video/mp4",
      33,
      16
    ])
    expect(done["bytes"]).not.toBe(0)
    const content = await get(g, "/v1/videos/" + id + "/content")
    expect([
      content.status,
      content.headers.get("content-type"),
      content.headers.get("cache-control"),
      content.headers.get("x-content-type-options"),
      new TextDecoder().decode(content.bytes.subarray(4, 8)),
      content.bytes.length
    ]).toEqual([200, "video/mp4", "private, no-store", "nosniff", "ftyp", Number(done["bytes"])])
    const sent = JSON.parse(fs.readFileSync(bodies, "utf8").split("\n")[0] ?? "{}") as Json
    expect([
      sent["prompt"],
      sent["width"],
      sent["video_frames"],
      sent["fps"],
      sent["output_format"],
      (sent["sample_params"] as Json | undefined)?.["sample_method"]
    ]).toEqual(["a red fox in the snow", 320, 33, 16, "avi", "euler"])

    // One job at a time.
    const slow = await create(g, "fake:slow")
    await waitGenerating(g, slow)
    const busy = await post(g, "/v1/videos", videoRequest("another"))
    expect([busy.status, busy.headers.get("retry-after")]).toEqual([429, "1"])
    expect(busy.body).toContain(`"code":"video_job_busy"`)
    // Cancel stops the runtime under the job.
    const cancelled = await post(g, `/v1/videos/${slow}/cancel`, "")
    expect(cancelled.status).toBe(200)
    expect(cancelled.body).toContain(`"cancellation_reason":"cancelled"`)
    expect(svc.running()).toBe("")

    const failed = await waitStatus(g, await create(g, "fake:fail"))
    expect([failed["status"], (failed["error"] as Json | undefined)?.["code"]]).toEqual([
      "failed",
      "video_generation_failed"
    ])

    // Memory pressure fails the active job with insufficient_memory.
    const pressured = await create(g, "fake:slow")
    await waitGenerating(g, pressured)
    await Effect.runPromise(jobs.failActiveForMemoryPressure())
    const p = await waitStatus(g, pressured)
    const e = (p["error"] ?? {}) as Json
    expect([p["status"], e["code"]]).toEqual(["failed", "insufficient_memory"])
    expect(
      String(e["message"]).startsWith("This computer is under memory pressure, so video generation wasn't started.")
    ).toBe(true)

    // Delete removes a finished job; its content goes with it.
    const del = await g.fetch("/v1/videos/" + id, { method: "DELETE" })
    await del.text()
    expect(del.status).toBe(204)
    const after = await get(g, "/v1/videos/" + id + "/content")
    expect(after.status).toBe(404)
    expect(new TextDecoder().decode(after.bytes)).toContain("video_job_not_found")
    await Effect.runPromise(jobs.shutdown().pipe(Effect.ignore))
    await Effect.runPromise(svc.close())
  },
  60_000
)

// Requests that never start a job.
test.skipIf(!runsHere)(
  "video job rejections",
  async () => {
    const { g, svc, jobs } = await newVideoGateway()
    const mismatch = await post(g, "/v1/videos", videoRequest("p").replace(`"width":320`, `"width":336`))
    expect(mismatch.status).toBe(400)
    expect(mismatch.body).toContain("accepts exactly 320x320")
    const unknown = await post(g, "/v1/videos", videoRequest("p").replace(VIDEO_MODEL, "wan9-nope"))
    expect(unknown.status).toBe(404)
    expect(unknown.body).toContain(`"code":"model_not_found"`)
    const missing = await get(g, "/v1/videos/6f1c2c3e-8a7b-4c1d-9e2f-0123456789ab")
    expect(missing.status).toBe(404)
    expect(new TextDecoder().decode(missing.bytes)).toContain("video_job_not_found")
    expect((await get(g, "/v1/videos/not-a-job")).status).not.toBe(200)
    expect((await post(g, "/v1/videos/6f1c2c3e-8a7b-4c1d-9e2f-0123456789ab", "")).status).toBe(405)
    await Effect.runPromise(jobs.shutdown().pipe(Effect.ignore))
    await Effect.runPromise(svc.close())
  },
  60_000
)

// usage_test.go: a job counts once, when it ends, however long it runs and whoever polls it.
test.skipIf(!runsHere)(
  "a video job counts once",
  async () => {
    const { g, svc, jobs } = await newVideoGateway()
    const totals = async () => {
      const now = Date.now()
      return Effect.runPromise(
        g.usage!.report({
          from: new Date(now - HOUR),
          to: new Date(now + 2 * HOUR),
          principal: "no-auth",
          group: ["principal", "model", "route"]
        })
      )
    }
    expect((await post(g, "/v1/videos", `{"model":""}`)).status).toBe(400)
    let rep = await totals()
    expect([rep.totals.requests, rep.totals.refused]).toEqual([1, 1])
    const id = await create(g, "a red fox in the snow")
    // Accepted but not finished: it has not counted yet.
    expect((await waitStatus(g, id))["status"]).toBe("completed")
    await get(g, "/v1/videos/" + id)
    await get(g, "/v1/videos/" + id + "/content")
    const end = Date.now() + 5000
    while ((rep = await totals()).totals.requests < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 10))
    expect([rep.totals.requests, rep.totals.failed, rep.totals.cancelled]).toEqual([2, 0, 0])
    expect(rep.totals.latencyMs.p50).not.toBeNull()
    expect(rep.groups.some((x) => x.model === VIDEO_MODEL && x.route === "video")).toBe(true)
    await Effect.runPromise(jobs.shutdown().pipe(Effect.ignore))
    await Effect.runPromise(svc.close())
  },
  60_000
)

// Video jobs are the exception: the request is accepted and the job then fails, with the only code a
// job's schema allows here (model_too_large_test.go's TestModelTooLargeVideoJobKeepsTSCode).
test.skipIf(!runsHere)("a video model too large fails its job with insufficient_memory", async () => {
  const tinyHost: HostProvider = {
    topology: () => ({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 1 << 20 }),
    snapshot: Effect.succeed({ available: 60 * GIB, pressure: "normal" }),
    footprint: () => Effect.succeed(undefined)
  }
  const { g, svc, jobs } = await newVideoGateway(tinyHost)
  const final = await waitStatus(g, await create(g, "a lighthouse"))
  const e = (final["error"] ?? {}) as Json
  expect([final["status"], e["code"]]).toEqual(["failed", "insufficient_memory"])
  expect(svc.running()).toBe("")
  await Effect.runPromise(jobs.shutdown().pipe(Effect.ignore))
  await Effect.runPromise(svc.close())
})

test.skipIf(!runsHere)(
  "AI SDK video generation discovers the qualified profile and retrieves MP4",
  async () => {
    const { g, svc, jobs } = await newVideoGateway()
    try {
      const { experimental_generateVideo } = await import("ai")
      const { localBaseVideo } = await import("../../../src/sdk/video.ts")
      const model = localBaseVideo(VIDEO_MODEL, { baseURL: g.url + "/v1", apiKey: "local-test" })
      const result = await experimental_generateVideo({ model, prompt: "a red fox", maxRetries: 0 })
      expect(result.video.mediaType).toBe("video/mp4")
      expect(new TextDecoder().decode(result.video.uint8Array.slice(4, 8))).toBe("ftyp")
    } finally {
      await Effect.runPromise(jobs.shutdown().pipe(Effect.ignore))
      await Effect.runPromise(svc.close())
    }
  },
  60000
)
