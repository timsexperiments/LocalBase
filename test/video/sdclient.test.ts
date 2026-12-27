// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The sd-server client: whom it talks to, what it sends, and which answers it believes. */
import { expect, test } from "bun:test"
import { ClientError } from "../../src/video/errors.ts"
import { backendInput, Client, containerSignature, decodeStdBase64 } from "../../src/video/sdclient.ts"
import { failureOf, run, serveLocal } from "../effects.ts"
import { AVI } from "./videotest.ts"

test.each(["http://127.0.0.1:8091", "http://127.0.0.1:8091/", "http://[::1]:8091/", "HTTP://127.0.0.1:1/"])(
  "the backend may be at %s",
  async (url) => {
    expect(await failureOf(Client.make(url))).toBeUndefined()
  }
)

test.each([
  "https://127.0.0.1:8091/",
  "http://localhost:8091/",
  "http://127.1:8091/",
  "http://0x7f.0.0.1:8091/",
  "http://[0:0:0:0:0:0:0:1]:8091/",
  "http://192.168.1.2:8091/",
  "http://user@127.0.0.1:8091/",
  "http://127.0.0.1:8091/sdcpp",
  "http://127.0.0.1:8091/?a=b",
  "http://127.0.0.1:8091/#x"
])("the backend may not be at %s", async (url) => {
  expect(await failureOf(Client.make(url))).toMatchObject({
    ...{ code: "invalid_base_url" },
    message: "Video backend URL must use a numeric loopback HTTP URL without a path."
  })
})

const job = (fields: Record<string, unknown> = {}) =>
  Response.json({ id: "j1", kind: "vid_gen", status: "queued", created: 1_760_000_000, ...fields })

const RESULT = {
  ...{ fps: 16, frame_count: 33, b64_json: Buffer.from(AVI).toString("base64") },
  ...{ output_format: "avi", mime_type: "video/x-msvideo" }
}
const completed = (result: Record<string, unknown> = {}) =>
  job({ status: "completed", result: { ...RESULT, ...result } })

/** A client of a backend that answers every request with this. */
const clientOf = async (answer: () => Response) => {
  const asked: Array<string> = []
  const { url } = serveLocal(async (request) => {
    asked.push([request.method, new URL(request.url).pathname, await request.text()].join(" ").trim())
    return answer()
  })
  return { client: await run(Client.make(url)), asked }
}

test("a job is submitted in sd-server's terms", async () => {
  const { client, asked } = await clientOf(() => job({ status: "generating" }))
  const submitted = await run(client.submit({ prompt: "a <cat>", width: 512, kind: "text" }))
  expect(submitted).toEqual({ id: "j1", status: "generating" })
  expect(asked).toEqual([`POST /sdcpp/v1/vid_gen {"prompt":"a \\u003ccat\\u003e","width":512}`])
  const early = await clientOf(() => completed())
  expect((await failureOf(early.client.submit({ prompt: "x" })))?.message).toBe(
    "Video backend returned an invalid response."
  )
})

test("a finished job's video is decoded", async () => {
  const { client, asked } = await clientOf(completed)
  expect(await run(client.get("j1"))).toMatchObject({
    ...{ status: "completed", media: { format: "avi", fps: 16, frames: 33, data: AVI } }
  })
  expect(asked).toEqual(["GET /sdcpp/v1/jobs/j1"])
})

test.each<[string, Response]>([
  ["the wrong type for its format", completed({ mime_type: "video/webm" })],
  ["data that is not its format", completed({ output_format: "webm", mime_type: "video/webm" })],
  ["data that is no base64", completed({ b64_json: "!!!!" })],
  ["a rate no number holds", completed({ fps: 1e19 })],
  ["a fractional rate", completed({ fps: 16.5 })],
  ["no frames", completed({ frame_count: 0 })],
  ["more frames than a number holds", completed({ frame_count: 2 ** 63 })],
  ["a field it does not know", completed({ extra: 1 })],
  ["another job's id", job({ id: "other" })],
  ["another kind of job", job({ kind: "img_gen" })],
  ["an unknown status", job({ status: "done" })],
  ...[-1, 1.5, null, 1e19, 2 ** 63].map((created): [string, Response] => [`the time ${created}`, job({ created })])
])("an answer with %s is not believed", async (_, answer) => {
  const { client } = await clientOf(() => answer)
  expect(await failureOf(client.get("j1"))).toMatchObject({
    ...{ code: "backend_response_invalid", message: "Video backend returned an invalid response." }
  })
})

test("a job id that could change the address is not asked for", async () => {
  const { client, asked } = await clientOf(job)
  expect((await failureOf(client.get("a/b"))) as ClientError).toMatchObject({ code: "invalid_job_id" })
  expect(asked).toEqual([])
})

const redirect = (status: number, location?: string) =>
  new Response(null, { status, headers: location === undefined ? {} : { location } })

test.each<[string, Response, Record<string, unknown>]>([
  [
    "an HTTP error",
    new Response("no", { status: 503 }),
    { code: "backend_request_failed", status: 503, message: "Video backend request failed with HTTP 503." }
  ],
  ["a redirect", redirect(302, "http://example.com/"), { message: `Get "http://example.com/": redirect refused` }],
  ["a redirect to nowhere", redirect(301), { code: "backend_request_failed", status: 301 }],
  ["too long an answer", job({ pad: "x".repeat(1000) }), { code: "backend_response_too_large" }],
  ["too large a video", completed(), { code: "backend_media_too_large" }]
])("%s fails the request", async (_, answer, expected) => {
  const { client } = await clientOf(() => answer)
  Object.assign(client, { maxResponse: 500, maxMedia: 8 })
  expect(await failureOf(client.get("j1"))).toMatchObject(expected)
})

test("the gateway's input becomes sd-server's", () => {
  const generation = { sampler: "euler", scheduler: "simple", steps: 20, flowShift: 3, cfgScale: 6 }
  expect(
    backendInput({
      ...{ kind: "speech", prompt: "p", negativePrompt: "n", videoFrames: 33, outputFormat: "avi", generation },
      ...{ portrait: { data: "IMG" }, audio: { data: "WAV" } }
    })
  ).toEqual({
    ...{ prompt: "p", negative_prompt: "n", video_frames: 33, output_format: "avi", init_image: "IMG" },
    sample_params: {
      ...{ sample_method: "euler", scheduler: "simple", sample_steps: 20, flow_shift: 3, guidance: { txt_cfg: 6 } }
    },
    audio: { format: "wav", data: "WAV" }
  })
  expect(backendInput({ kind: "image", image: { data: "I" } })).toEqual({ prompt: null, init_image: "I" })
})

test("a container is known by its first bytes, and base64 is read strictly", () => {
  expect(["avi", "webp", "mp4"].map((format) => containerSignature(format, AVI))).toEqual([true, false, false])
  expect(containerSignature("webm", new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]))).toBe(true)
  const abc = new Uint8Array([65, 66, 67])
  expect(["QUJD", "QUJ\nD", "QUI", "QU-D"].map(decodeStdBase64)).toEqual([abc, abc, undefined, undefined])
})
