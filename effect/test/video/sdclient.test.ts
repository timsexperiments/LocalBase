// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/video sdclient.go (no Go tests of its own; the gateway's video e2e drives it): the base
// URL rule, the envelope and media checks, the limits and the native request body.
import { afterAll, expect, test } from "bun:test"
import { Effect } from "effect"
import { ClientError, VideoError } from "../../src/video/errors.ts"
import { backendInput, Client, containerSignature, decodeStdBase64 } from "../../src/video/sdclient.ts"

const AVI = new Uint8Array(
  [..."RIFF"]
    .map((c) => c.charCodeAt(0))
    .concat(
      [0, 0, 0, 0],
      [..."AVI "].map((c) => c.charCodeAt(0))
    )
)
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64")

let reply: (req: Request) => Response = () => new Response("{}")
const requests: Array<{ method: string; path: string; body: string }> = []
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (req) => {
    requests.push({ method: req.method, path: new URL(req.url).pathname, body: await req.text() })
    return reply(req)
  }
})
afterAll(() => server.stop(true))

const client = () => Effect.runPromise(Client.make(`http://127.0.0.1:${server.port}/`))
const flip = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(e))

const envelope = (o: Record<string, unknown>) =>
  Response.json({ id: "j1", kind: "vid_gen", status: "queued", created: 1_760_000_000, ...o })

test("NewClient accepts only a numeric loopback HTTP URL without a path", async () => {
  for (const ok of ["http://127.0.0.1:8091/", "http://127.0.0.1:8091", "http://[::1]:8091/", "HTTP://127.0.0.1:1/"]) {
    await Effect.runPromise(Client.make(ok))
  }
  for (const bad of [
    "https://127.0.0.1:8091/",
    "http://localhost:8091/",
    "http://127.1:8091/",
    "http://0x7f.0.0.1:8091/",
    "http://user@127.0.0.1:8091/",
    "http://127.0.0.1:8091/sdcpp",
    "http://127.0.0.1:8091/?a=b",
    "http://127.0.0.1:8091/#x",
    "http://[0:0:0:0:0:0:0:1]:8091/",
    "http://192.168.1.2:8091/"
  ]) {
    const e = await flip(Client.make(bad))
    expect(e.code).toBe("invalid_base_url")
    expect(e.message).toBe("Video backend URL must use a numeric loopback HTTP URL without a path.")
  }
})

test("submit posts the native input and accepts queued or generating", async () => {
  const c = await client()
  requests.length = 0
  reply = () => envelope({ status: "generating" })
  const got = await Effect.runPromise(c.submit({ prompt: "a <cat>", width: 512, kind: "text" }))
  expect(got).toEqual({ id: "j1", status: "generating" })
  expect(requests[0]?.method).toBe("POST")
  expect(requests[0]?.path).toBe("/sdcpp/v1/vid_gen")
  expect(requests[0]?.body).toBe('{"prompt":"a \\u003ccat\\u003e","width":512}')
  reply = () => envelope({ status: "completed" })
  expect((await flip(c.submit({ prompt: "x" }))).message).toBe("Video backend returned an invalid response.")
})

test("get decodes a completed job's media and checks its container", async () => {
  const c = await client()
  reply = () =>
    envelope({
      status: "completed",
      result: { fps: 16, frame_count: 33, b64_json: b64(AVI), output_format: "avi", mime_type: "video/x-msvideo" }
    })
  const got = await Effect.runPromise(c.get("j1"))
  expect(got.status).toBe("completed")
  expect(got.media?.format).toBe("avi")
  expect(got.media?.fps).toBe(16)
  expect(got.media?.frames).toBe(33)
  expect(got.media?.data).toEqual(AVI)
  expect(requests.at(-1)?.path).toBe("/sdcpp/v1/jobs/j1")

  const bad: Array<Record<string, unknown>> = [
    { fps: 16, frame_count: 33, b64_json: b64(AVI), output_format: "avi", mime_type: "video/webm" },
    { fps: 1e19, frame_count: 33, b64_json: b64(AVI), output_format: "avi", mime_type: "video/x-msvideo" },
    { fps: 16, frame_count: 2 ** 63, b64_json: b64(AVI), output_format: "avi", mime_type: "video/x-msvideo" },
    { fps: 16.5, frame_count: 33, b64_json: b64(AVI), output_format: "avi", mime_type: "video/x-msvideo" },
    { fps: 16, frame_count: 0, b64_json: b64(AVI), output_format: "avi", mime_type: "video/x-msvideo" },
    { fps: 16, frame_count: 33, b64_json: b64(AVI), output_format: "webm", mime_type: "video/webm" },
    { fps: 16, frame_count: 33, b64_json: "!!!!", output_format: "avi", mime_type: "video/x-msvideo" },
    { fps: 16, frame_count: 33, b64_json: b64(AVI), output_format: "avi", mime_type: "video/x-msvideo", extra: 1 }
  ]
  for (const result of bad) {
    reply = () => envelope({ status: "completed", result })
    expect((await flip(c.get("j1"))).message).toBe("Video backend returned an invalid response.")
  }
})

test("get refuses a bad job ID, a mismatched ID and an invalid envelope", async () => {
  const c = await client()
  expect((await flip(c.get("a/b"))) as ClientError).toMatchObject({ code: "invalid_job_id" })
  reply = () => envelope({ id: "other" })
  expect(await flip(c.get("j1"))).toMatchObject({ code: "backend_response_invalid" })
  for (const o of [
    { kind: "img_gen" },
    { created: -1 },
    { created: 1.5 },
    { created: null },
    { created: 1e19 },
    { created: 2 ** 63 },
    { status: "done" }
  ]) {
    reply = () => envelope(o)
    expect(await flip(c.get("j1"))).toMatchObject({ code: "backend_response_invalid" })
  }
  // encoding/json matches struct fields without regard to case
  reply = () => Response.json({ ID: "j1", Kind: "vid_gen", STATUS: "failed", Created: 0 })
  expect(await Effect.runPromise(c.get("j1"))).toEqual({ id: "j1", status: "failed" })
})

test("a failed status, a redirect and an oversized response fail", async () => {
  const c = await client()
  reply = () => new Response("no", { status: 503 })
  expect(await flip(c.get("j1"))).toMatchObject({
    code: "backend_request_failed",
    status: 503,
    message: "Video backend request failed with HTTP 503."
  })
  reply = () => new Response(null, { status: 302, headers: { location: "http://example.com/" } })
  const r = await flip(c.get("j1"))
  expect(r).toBeInstanceOf(VideoError)
  // Go's http.Client puts the Location value, not the request URL, in the url.Error
  expect(r.message).toBe(`Get "http://example.com/": redirect refused`)
  reply = () => new Response(null, { status: 307, headers: { location: "/x" } })
  expect((await flip(c.submit({ prompt: "p" }))).message).toBe(`Post "/x": redirect refused`)
  // a 3xx without a Location is returned as it is
  reply = () => new Response(null, { status: 302, headers: { location: "" } })
  expect(await flip(c.get("j1"))).toMatchObject({ code: "backend_request_failed", status: 302 })
  reply = () => new Response(null, { status: 301 })
  expect(await flip(c.get("j1"))).toMatchObject({ code: "backend_request_failed", status: 301 })
  c.maxResponse = 64
  reply = () => envelope({ pad: "x".repeat(100) })
  expect(await flip(c.get("j1"))).toMatchObject({ code: "backend_response_too_large" })
  c.maxResponse = 1 << 20
  c.maxMedia = 8
  reply = () =>
    envelope({
      status: "completed",
      result: { fps: 16, frame_count: 33, b64_json: b64(AVI), output_format: "avi", mime_type: "video/x-msvideo" }
    })
  expect(await flip(c.get("j1"))).toMatchObject({ code: "backend_media_too_large" })
})

test("backendInput maps the gateway's input to sd-server's", () => {
  expect(
    backendInput({
      kind: "speech",
      prompt: "p",
      negativePrompt: "n",
      videoFrames: 33,
      outputFormat: "avi",
      generation: { sampler: "euler", scheduler: "simple", steps: 20, flowShift: 3, cfgScale: 6 },
      portrait: { data: "IMG" },
      audio: { data: "WAV" }
    })
  ).toEqual({
    prompt: "p",
    negative_prompt: "n",
    video_frames: 33,
    output_format: "avi",
    sample_params: {
      sample_method: "euler",
      scheduler: "simple",
      sample_steps: 20,
      flow_shift: 3,
      guidance: { txt_cfg: 6 }
    },
    init_image: "IMG",
    audio: { format: "wav", data: "WAV" }
  })
  expect(backendInput({ kind: "image", image: { data: "I" } })).toEqual({ prompt: null, init_image: "I" })
})

test("container signatures and base64", () => {
  expect(containerSignature("avi", AVI)).toBe(true)
  expect(containerSignature("webp", AVI)).toBe(false)
  expect(containerSignature("webm", new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]))).toBe(true)
  expect(containerSignature("mp4", AVI)).toBe(false)
  expect(decodeStdBase64("QUJD")).toEqual(new Uint8Array([65, 66, 67]))
  expect(decodeStdBase64("QUJ\nD")).toEqual(new Uint8Array([65, 66, 67]))
  expect(decodeStdBase64("QUI")).toBeUndefined()
  expect(decodeStdBase64("QU-D")).toBeUndefined()
})
