// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Body limits, uploaded files and routing. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { FakeAPI, answer, get, multipartForm, plainUI, post, send, upload, withCSRF, wrap } from "./harness.ts"

const text = (s: string) => new TextEncoder().encode(s)

/** A body that never ends, counting what was pulled from it. */
const endless = () => {
  const counter = { pulled: 0 }
  const chunk = new Uint8Array(64 << 10)
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      counter.pulled += chunk.length
      c.enqueue(chunk)
    }
  })
  return { stream, counter }
}

/** An upload whose body is a stream. */
const uploadStream = async (body: ReadableStream<Uint8Array>) => {
  const api = new FakeAPI()
  const web = plainUI({ noAuth: true, call: wrap(api.call) })
  const headers = new Headers({
    "Content-Type": "multipart/form-data; boundary=b",
    "HX-Request": "true",
    "X-Localbase-Ui": "1",
    "Sec-Fetch-Site": "same-origin"
  })
  withCSRF(web.ui, headers)
  const request = { method: "POST", url: "/app/voices", host: "127.0.0.1:2273", headers, body }
  const res = await Effect.runPromise(web.handle(request))
  return { api, body: await res.text() }
}

describe("body limits", () => {
  test("a body past the limit is refused without being read whole", async () => {
    const { stream, counter } = endless()
    const { api, body } = await uploadStream(stream)
    expect(body).toContain("The recording is too large.")
    expect(api.calls.filter((c) => c.startsWith("POST"))).toEqual([])
    expect(counter.pulled).toBeLessThan((13 << 20) + (256 << 10))
  })

  test("a body that cannot be read is an error, not an empty body", async () => {
    const broken = new ReadableStream<Uint8Array>({
      pull(c) {
        c.error(new Error("connection reset"))
      }
    })
    const { api, body } = await uploadStream(broken)
    expect(body).toContain("The recording is too large.")
    expect(api.calls.filter((c) => c.startsWith("POST"))).toEqual([])
  })

  test("a form post past 64 KiB is a 400", async () => {
    const u = plainUI({ noAuth: true })
    const w = await post(u, "/app/usage/change", { big: "x".repeat(64 << 10) })
    expect([w.status, w.body]).toEqual([400, "Bad request\n"])
  })
})

describe("uploaded files", () => {
  test.each([
    ["a.wav", "a.wav"],
    ["../secret/dir/a.wav", "a.wav"]
  ])("%s reaches the API as %s", async (sent, want) => {
    const api = new FakeAPI()
    api.reply = answer(200, `{"text":"hi"}`)
    const u = plainUI({ noAuth: true, call: wrap(api.call) })
    const form = multipartForm([], [["file", sent, text("RIFF")]])
    await upload(u, "/app/lab/transcribe", form.body, form.ctype)
    expect(api.bodyText).toContain(`filename="${want}"`)
    expect(api.bodyText).not.toContain("secret")
  })

  test("a part with an empty file name is not a file", async () => {
    const api = new FakeAPI()
    const u = plainUI({ noAuth: true, call: wrap(api.call) })
    const form = multipartForm([], [["file", "", text("RIFF")]])
    const w = await upload(u, "/app/lab/transcribe", form.body, form.ctype)
    expect(w.body).toContain("Choose or record audio first.")
    expect(api.calls).toEqual([])
  })
})

describe("routing", () => {
  const u = plainUI({ noAuth: true })

  test.each(["POST", "PUT", "DELETE"])("%s where only GET is served is a 405 naming it", async (method) => {
    const w = await send(u, method, "/")
    expect([w.status, w.headers.get("Allow"), w.body]).toEqual([405, "GET, HEAD", "Method Not Allowed\n"])
  })

  test.each([
    ["/app//models", "/app/models"],
    ["/app/models/m/../../admin", "/app/admin"],
    ["/app/./models?x=1", "/app/models?x=1"],
    ["//", "/"],
    ["//elsewhere.example", "/elsewhere.example"],
    ["/app/..\\\\elsewhere.example/..", "/app"],
    ["/\\elsewhere.example//", "/%5Celsewhere.example/"],
    ["/app//models/m/a%2Fb%20c", "/app/models/m/a%2Fb%20c"]
  ])("%s is redirected to %s", async (target, want) => {
    const w = await send(u, "GET", target)
    expect([w.status, w.headers.get("Location")]).toEqual([307, want])
  })

  test.each(["/app/assets/no%2Fsuch", "/foo", "/app/models/m"])("%s is not found", async (path) => {
    expect((await get(u, path)).status).toBe(404)
  })
})
