// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Templates } from "../../src/web/template/templates.ts"
import { bytes, openApp } from "./harness.ts"

const TOO_LARGE = "The recording is too large."

const sendRecording = async (pull: (c: ReadableStreamDefaultController<Uint8Array>) => void) => {
  const app = openApp()
  const body = new ReadableStream<Uint8Array>({ pull })
  const answer = await app.sendOwn("/app/voices", "multipart/form-data; boundary=b", body)
  return { app, answer }
}

describe("body limits", () => {
  test("a body past the limit is refused without being read whole", async () => {
    const chunk = new Uint8Array(64 << 10)
    let pulled = 0
    const { app, answer } = await sendRecording((c) => {
      pulled += chunk.length
      c.enqueue(chunk)
    })
    expect(answer.body).toContain(TOO_LARGE)
    expect(app.api.changes).toEqual([])
    expect(pulled).toBeLessThan((13 << 20) + (256 << 10))
  })

  test("a body that cannot be read is an error, not an empty body", async () => {
    const { app, answer } = await sendRecording((c) => c.error(new Error("connection reset")))
    expect(answer.body).toContain(TOO_LARGE)
    expect(app.api.changes).toEqual([])
  })

  test("a form past 64 KiB is a 400", async () => {
    const answer = await openApp().post("/app/usage/change", { big: "x".repeat(64 << 10) })
    expect([answer.status, answer.body]).toEqual([400, "Bad request\n"])
  })
})

describe("uploaded files", () => {
  test.each([["a.wav"], ["../secret/dir/a.wav"]])("%s reaches the API as a.wav", async (name) => {
    const app = openApp()
    await app.upload("/app/lab/transcribe", {}, { file: [name, "RIFF"] })
    expect(app.api.last.text).toContain(`filename="a.wav"`)
    expect(app.api.last.text).not.toContain("secret")
  })

  test("a voice reaches the API as it was sent", async () => {
    const app = openApp({ api: { "POST /_localbase/voices": [201, { id: "voice-0123456789ab", name: "N" }] } })
    const answer = await app.upload("/app/voices", { name: "N" }, { file: ["a.wav", "RIFF"] })
    const [sent] = app.api.changes
    expect(sent?.contentType).toBe("multipart/form-data; boundary=testboundary0123456789")
    expect(sent?.text).toContain("RIFF")
    expect(answer.body).toContain("Added N.")
  })

  test("a part with an empty file name is not a file", async () => {
    const app = openApp()
    const answer = await app.upload("/app/lab/transcribe", {}, { file: ["", "RIFF"] })
    expect(answer.body).toContain("Choose or record audio first.")
    expect(app.api.calls).toEqual([])
  })
})

describe("routing", () => {
  const app = openApp()

  test("a method no route takes is a 405 naming those that are", async () => {
    const answer = await app.send("PUT", "/")
    expect([answer.status, answer.headers.get("Allow"), answer.body]).toEqual([
      405,
      "GET, HEAD",
      "Method Not Allowed\n"
    ])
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
    const answer = await app.get(target)
    expect([answer.status, answer.headers.get("Location")]).toEqual([307, want])
  })

  test.each(["/app/assets/no%2Fsuch", "/foo", "/app/models/m"])("%s is not found", async (path) => {
    expect((await app.get(path)).status).toBe(404)
  })
})

test.each([
  ["same-origin", 200],
  ["none", 200],
  [undefined, 200],
  ["same-site", 403],
  ["cross-site", 403],
  ["something-new", 403]
])("a voice preview, which costs the model time, for a page that is %s is a %d", async (site, status) => {
  const app = openApp()
  const answer = await app.get("/app/lab/voices/preview?model=m&voice=v", { "Sec-Fetch-Site": site })
  expect([answer.status, app.api.calls.length]).toEqual([status, status === 200 ? 1 : 0])
})

test.each([
  ["/app/chat", "no-store"],
  ["/app/settings", "no-store"],
  ["/app/models", "no-store"],
  ["/app/nowhere", "no-store"],
  ["/app/assets/app.css", "no-cache"]
])("%s is kept by a browser as %s", async (path, want) => {
  expect((await openApp({ as: ["models:read"] }).get(path)).headers.get("Cache-Control")).toBe(want)
})

describe("sign-in pages", () => {
  const { ui } = openApp()
  const request = (host = "127.0.0.1") => ({ method: "GET", url: "/app/login", host, headers: new Headers() })

  test.each([
    ["help", () => ui.loginHelp(request(), 401)],
    ["once", () => ui.loginOnce(request())],
    ["expired", () => ui.loginExpired(request(), 410)],
    ["too many", () => ui.loginTooMany(request())],
    ["unavailable", () => ui.loginUnavailable(request(), 503)],
    ["wrong address", () => ui.loginWrongAddress(request("other.test"), "https://sign-in.example")]
  ])("%s allows nothing inline", async (_, render) => {
    const answer = render()
    const policy = answer.headers.get("Content-Security-Policy") ?? ""
    for (const rule of ["default-src 'none'", "style-src 'self'", "font-src 'self'", "base-uri 'none'"])
      expect(policy).toContain(rule)
    expect(policy).not.toContain("unsafe-")
    expect(await answer.text()).not.toMatch(/<style| style="/)
  })
})

test("a page whose template fails is a logged 500 with none of the page", async () => {
  const logged: Array<string> = []
  const app = openApp({ log: (level, _, attrs) => void ("template" in attrs && logged.push(level)) })
  const text = `{{define "layout"}}<p>part of a page</p>{{index .No 5}}{{end}}`
  app.ui.pages.set("settings", new Templates([{ name: "settings", text }]))
  const answer = await app.get("/app/settings")
  expect(answer.status).toBe(500)
  expect(answer.body).not.toContain("part of a page")
  expect(logged).toEqual(["error"])
})

test("a video's ranges are cut from one fetch of it", async () => {
  const video = "0123456789".repeat(100)
  const headers = new Headers({ "Content-Type": "video/mp4" })
  const app = openApp({ api: { "GET /v1/videos/job1/content": { status: 200, headers, body: bytes(video) } } })
  for (const start of [0, 100, 200]) {
    const answer = await app.get("/app/lab/video/job1/content", { Range: `bytes=${start}-${start + 98}` })
    expect([answer.status, answer.body]).toEqual([206, video.slice(start, start + 99)])
  }
  expect(app.api.calls.filter((c) => c.path.endsWith("/content"))).toHaveLength(1)
})
