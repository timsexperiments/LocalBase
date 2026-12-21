// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** lab_test.go and labruns_test.go: the Studio's tools, the tray of runs, the landing and voices. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { gunzipSync } from "node:zlib"
import type { Principal } from "../../src/auth/auth.ts"
import { readMultipart } from "../../src/gateway/httpx/multipart.ts"
import { unloadingMessage, apiError } from "../../src/web/core.ts"
import { TEMPLATE_FILES } from "../../src/web/assets.ts"
import { results } from "../../src/web/lab.ts"
import { randomSeed } from "../../src/web/labimage.ts"
import { agoText } from "../../src/web/labruns.ts"
import { englishOnly } from "../../src/web/labtranscript.ts"
import { catalog } from "../runtime/llmtest.ts"
import {
  type APICall,
  FakeAPI,
  answer,
  bodyJSON,
  configWith,
  get,
  installedRoot,
  llmView,
  mainOf,
  multipartForm,
  plainUI,
  post,
  send,
  upload,
  wrap
} from "./harness.ts"

const text = (s: string) => new TextEncoder().encode(s)
const b64 = (s: string | Uint8Array) => Buffer.from(typeof s === "string" ? text(s) : s).toString("base64")
const count = (s: string, sub: string) => s.split(sub).length - 1
const noAuthUI = (call: APICall, extra: Parameters<typeof plainUI>[0] = {}) =>
  plainUI({ noAuth: true, call: wrap(call), ...extra })

/** waitSpeech follows a script's tray item until it ends. */
const waitSpeech = async (web: ReturnType<typeof plainUI>, started: string): Promise<string> => {
  const m = /id="run-(sp[0-9a-f]+)"/.exec(started)
  if (m === null) throw new Error("no tray item: " + started)
  for (let i = 0; i < 500; i++) {
    const w = await get(web, "/app/lab/speech/" + m[1], { "HX-Request": "true" })
    if (!w.body.includes("data-poll")) return w.body
    await Bun.sleep(5)
  }
  throw new Error("the script never ended")
}

/** fakeRuns answers the runs API the way the gateway does (DESIGN §21). */
class FakeRuns {
  calls: Array<string> = []
  constructor(
    public status: string,
    public reason = ""
  ) {}
  run = () =>
    `{"id":"run_1","target":"/v1/images/generations","status":"${this.status}","reason":"${this.reason}","label":"Image"}`
  call: APICall = (p, method, path, ct, body) => this.respond(p, method, path, ct, body)
  respond(_p: Principal | undefined, method: string, path: string, _ct: string, _body: Uint8Array | undefined) {
    this.calls.push(method + " " + path)
    if (method === "GET" && path === "/_localbase/runs") {
      return answer(
        200,
        `{"object":"list","data":[${this.run()},{"id":"run_c","target":"/v1/chat/completions","status":"in_progress"}]}`
      )
    }
    if (method === "POST" && path === "/_localbase/runs/v1/images/generations") {
      return answer(202, `{"id":"run_1","target":"/v1/images/generations","status":"queued"}`)
    }
    if (method === "GET" && path === "/_localbase/runs/run_1") return answer(200, this.run())
    if (method === "GET" && path === "/_localbase/runs/run_1/result") {
      return answer(200, `{"data":[{"b64_json":"${b64("\x89PNG")}"}]}`)
    }
    if (path === "/_localbase/runs/run_1/cancel" || method === "DELETE") {
      this.status = "cancelled"
      return answer(200, "{}")
    }
    return answer(404, `{"error":{"message":"not found"}}`)
  }
}

/** imageCalls records what the Image studio asks the runs API for. */
class ImageCalls extends FakeRuns {
  bodies: Array<Record<string, unknown>> = []
  seeds: Array<number> = []
  override respond(p: Principal | undefined, method: string, path: string, ct: string, body: Uint8Array | undefined) {
    if (method === "POST" && path === "/_localbase/runs/v1/images/generations") {
      this.bodies.push(bodyJSON(body))
      return answer(202, `{"id":"run_1","target":"/v1/images/generations","status":"queued"}`)
    }
    if (path === "/_localbase/runs/run_1/result") {
      const data = this.seeds.map((s) => `{"b64_json":"${b64("\x89PNG")}","seed":${s}}`)
      return answer(200, `{"data":[${data.join(",")}]}`)
    }
    return super.respond(p, method, path, ct, body)
  }
}

/** A real PNG header, so an edit can read its size. */
const testPNG = (w: number, h: number): Uint8Array => {
  const b = new Uint8Array(33)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13], 0)
  b.set(text("IHDR"), 12)
  const v = new DataView(b.buffer)
  v.setUint32(16, w)
  v.setUint32(20, h)
  return b
}

describe("lab", () => {
  test("TestLabSpeechCallsTheAPIAndServesTheResult", async () => {
    const api = new FakeAPI()
    api.reply = answer(200, "RIFFwav")
    const u = noAuthUI(api.call)
    const w = await post(u, "/app/lab/speech", { model: "m", input: "hi", voice: "af_heart" })
    const html = await waitSpeech(u, w.body)
    expect(api.path).toBe("/v1/audio/speech")
    expect(api.bodyText).toContain(`"voice":"af_heart"`)
    const i = html.indexOf("/app/lab/results/")
    expect(i).toBeGreaterThanOrEqual(0)
    expect(html).not.toContain("<html")
    const path = html.slice(i, i + "/app/lab/results/".length + 32)
    const res = await get(u, path)
    expect(res.status).toBe(200)
    expect(res.body).toBe("RIFFwav")
  })

  test("TestLabShowsAPIErrors", async () => {
    const api = new FakeAPI()
    api.reply = answer(400, `{"error":{"message":"Voice \\"x\\" is not supported <b>.","code":"voice_not_supported"}}`)
    const u = noAuthUI(api.call)
    const w = await post(u, "/app/lab/speech", { model: "m", input: "hi", voice: "x" })
    const html = await waitSpeech(u, w.body)
    expect(html).toContain(`role="alert"`)
    expect(html).toContain("&lt;b&gt;")
    const seed = await post(u, "/app/lab/image", { prompt: "a", seed: "1.5" })
    expect(seed.body).toContain("seed must be a whole number.")
    expect(api.path).toBe("/v1/audio/speech")
  })

  test("TestLabRequiresUIRequests", async () => {
    const api = new FakeAPI()
    const u = noAuthUI(api.call)
    for (const path of [
      "/app/lab/speech",
      "/app/lab/transcribe",
      "/app/lab/video",
      "/app/lab/video/6f1c2c3e-8a7b-4c1d-9e2f-0123456789ab/cancel",
      "/app/voices",
      "/app/voices/voice-0123456789ab/delete"
    ]) {
      const w = await post(u, path, {}, { edit: (h) => h.set("Sec-Fetch-Site", "cross-site") })
      expect(w.status).toBe(403)
      expect(api.path).toBe("")
    }
  })

  test("TestVoicesPage", async () => {
    const list = `{"object":"list","data":[{"id":"voice-0123456789ab","name":"Narrator <i>","durationMs":4000,"sizeBytes":10,"sha256":"x","createdAt":"2026-10-20T10:00:00.000Z","consent":{"statement":"voice-consent-v1","attestedAt":"2026-10-20T10:00:00.000Z"}}],
		"canManage":%s,"limits":{"minSeconds":3,"maxSeconds":30,"maxUploadBytes":1,"maxVoices":32},"consentStatement":"I have the right."}`
    for (const manage of ["true", "false"]) {
      const api = new FakeAPI()
      api.reply = answer(200, list.replace("%s", manage))
      const w = await get(noAuthUI(api.call), "/app/voices")
      expect(w.status).toBe(200)
      expect(w.body).toContain("Narrator &lt;i&gt;")
      expect(w.body).toContain("4.0 s")
      expect(w.body.includes("Add a voice")).toBe(manage === "true")
      expect(w.body.includes("/app/voices/voice-0123456789ab/audio")).toBe(manage === "true")
    }
    // Uploads pass through unchanged, with their multipart boundary.
    const api = new FakeAPI()
    api.reply = answer(201, `{"id":"voice-0123456789ab","name":"N"}`)
    const u = noAuthUI(api.call)
    const w = await upload(u, "/app/voices", text("--b\r\n\r\n--b--"), "multipart/form-data; boundary=b")
    expect(api.calls).toEqual(["POST /_localbase/voices multipart/form-data; boundary=b", "GET /_localbase/voices "])
    expect(w.body).toContain("Added N.")
  })

  test("TestLabVideo", async () => {
    const cat = await catalog()
    const ids = ["wan2.1-t2v-1.3b-q8_0", "fastwan2.2-ti2v-5b-q6_k", "wan2.2-s2v-14b-fp8"]
    const cfg = configWith({ video: ids }, { video: "wan2.1-t2v-1.3b-q8_0" })
    const api = new FakeAPI()
    const u = noAuthUI(api.call, { catalog: cat, llm: llmView(cfg), rootDir: installedRoot(cat, ...ids) })

    const page = (await get(u, "/app/studio/video")).body
    expect(page).toContain(`value="wan2.1-t2v-1.3b-q8_0"`)
    expect(page).toContain(`value="fastwan2.2-ti2v-5b-q6_k"`)
    expect(page).not.toContain(`value="wan2.2-s2v-14b-fp8"`)
    expect(page).toContain("About 2 seconds, square. It can take up to")
    expect(page).not.toContain("data-video-source")
    const opts = await get(u, "/app/lab/video/options?model=fastwan2.2-ti2v-5b-q6_k", {
      "HX-Request": "true",
      "HX-Target": "lab-video-options"
    })
    expect(opts.body).toContain(`data-width="480" data-height="832"`)
    expect(opts.body).not.toContain("<html")

    // Create with a starting picture.
    const form = multipartForm(
      [
        ["model", "fastwan2.2-ti2v-5b-q6_k"],
        ["prompt", "a boat"]
      ],
      [["input_reference", "start.png", text("\x89PNGfake")]]
    )
    const id = "6f1c2c3e-8a7b-4c1d-9e2f-0123456789ab"
    api.reply = answer(
      202,
      `{"object":"localbase.video.job","id":"${id}","status":"queued","created_at":${Math.trunc(Date.now() / 1000)}}`
    )
    let w = await upload(u, "/app/lab/video", form.body, form.ctype)
    let sent = bodyJSON(api.body)
    expect(api.path).toBe("/v1/videos")
    expect([sent.width, sent.height, sent.frames, sent.fps]).toEqual([480, 832, 81, 16])
    expect(sent.input_reference).toBe(b64("\x89PNGfake"))
    const frag = w.body
    for (const want of [
      `hx-get="/app/lab/video/${id}"`,
      `hx-trigger="every 2s"`,
      "/cancel",
      "Waiting for its turn",
      "it keeps going",
      "video-tall",
      "a boat"
    ])
      expect(frag).toContain(want)
    expect(frag).not.toContain("%")
    expect(w.headers.get("HX-Retarget")).toBe("#lab-items")
    // It is still there after leaving and coming back, and the indicator counts it.
    api.reply = answer(200, `{"object":"localbase.video.job","id":"${id}","status":"in_progress","created_at":1}`)
    w = await get(u, "/app/studio/video")
    expect(w.body).toContain("Making the video")
    expect(w.body).toContain(`id="run-${id}"`)
    expect(w.body).toContain("taking a while")
    expect((await get(u, "/app/lab/active")).body).toContain(`"video":1`)

    // Completed: the video plays, with byte ranges.
    api.reply = answer(
      200,
      `{"object":"localbase.video.job","id":"${id}","status":"completed","created_at":1,"completed_at":2,"content_type":"video/mp4","bytes":10,"fps":16,"frames":81}`
    )
    w = await get(u, "/app/lab/video/" + id, { "HX-Request": "true" })
    expect(w.body).toContain(`<video controls playsinline preload="metadata" src="/app/lab/video/${id}/content#t=0.1"`)
    expect(w.body).not.toContain("every 2s")
    api.reply = { status: 200, headers: new Headers({ "Content-Type": "video/mp4" }), body: text("0123456789") }
    w = await get(u, "/app/lab/video/" + id + "/content", { Range: "bytes=2-5" })
    expect(w.status).toBe(206)
    expect(w.body).toBe("2345")
    expect(w.headers.get("Content-Type")).toBe("video/mp4")

    // Failed jobs show the API's message.
    api.reply = answer(
      200,
      `{"object":"localbase.video.job","id":"${id}","status":"failed","created_at":1,"completed_at":2,"error":{"code":"insufficient_memory","message":"Not enough free memory."}}`
    )
    w = await get(u, "/app/lab/video/" + id)
    expect(w.body).toContain("isn’t enough free memory")
    expect(w.body).toContain("Try again")
    expect(w.body).toContain("/app/models/running")

    // Try again sends the same words, model and picture.
    api.reply = answer(
      202,
      `{"object":"localbase.video.job","id":"7f1c2c3e-8a7b-4c1d-9e2f-0123456789ab","status":"queued","created_at":2}`
    )
    w = await post(u, `/app/lab/video/${id}/again`, {})
    sent = bodyJSON(api.body)
    expect(api.path).toBe("/v1/videos")
    expect(sent.prompt).toBe("a boat")
    expect(sent.model).toBe("fastwan2.2-ti2v-5b-q6_k")
    expect(sent.input_reference).toBe(b64("\x89PNGfake"))

    // Only one runs at a time: it says what to do.
    api.reply = answer(429, `{"error":{"code":"video_job_busy","message":"A local video job is already in progress."}}`)
    w = await post(u, `/app/lab/video/${id}/again`, {})
    expect(w.body).toContain("One video at a time")
    expect(w.body).not.toContain("already in progress")

    // Remove deletes the job; one the API has forgotten leaves the tray.
    await post(u, `/app/lab/video/${id}/remove`, {})
    expect(api.method).toBe("DELETE")
    expect(api.path).toBe("/v1/videos/" + id)
    api.reply = answer(404, `{"error":{"message":"gone"}}`)
    expect((await get(u, "/app/studio/video")).body).not.toContain(`id="run-`)
  })

  test("TestVoicesSheets", async () => {
    const list = `{"object":"list","data":[{"id":"voice-0123456789ab","name":"Narrator","durationMs":4000,"createdAt":"2026-10-20T10:00:00.000Z"}],
		"canManage":%s,"limits":{"minSeconds":3,"maxSeconds":30},"consentStatement":"I have the right."}`
    const api = new FakeAPI()
    api.reply = answer(200, list.replace("%s", "true"))
    let html = (await get(noAuthUI(api.call), "/app/voices")).body
    for (const want of [
      `data-open-sheet="voice-add" aria-haspopup="dialog" aria-label="Add a voice"`,
      `<dialog id="voice-add" class="sheet`,
      `data-close-sheet-on-success`,
      `data-play="/app/voices/voice-0123456789ab/audio" aria-label="Play Narrator" aria-pressed="false"`,
      `<dialog id="voice-voice-0123456789ab" class="sheet`,
      `href="/app/studio/speech">Use in Speech</a>`,
      "Delete voice",
      "js/voices.js"
    ])
      expect(html).toContain(want)
    api.reply = answer(200, list.replace("%s", "false"))
    html = (await get(noAuthUI(api.call), "/app/voices")).body
    for (const gone of ["data-play", `id="voice-add"`, "Delete voice"]) expect(html).not.toContain(gone)
    expect(html).toContain("Narrator")
  })

  test("TestLabImageSeed", async () => {
    const api = new FakeAPI()
    api.reply = answer(200, `{"data":[{"b64_json":"cG5n"}]}`)
    const u = noAuthUI(api.call)
    const sendSeed = async (form: Record<string, string>) => {
      await post(u, "/app/lab/image", form)
      const seed = bodyJSON(api.body).seed
      if (typeof seed !== "number") throw new Error("no seed: " + api.bodyText)
      return seed
    }
    expect(await sendSeed({ prompt: "a", seed: "7" })).toBe(7)
    const seen = new Set<number>()
    for (let i = 0; i < 8; i++) {
      const got = await sendSeed({ prompt: "a", seed: " " })
      expect(got).toBeGreaterThanOrEqual(0)
      expect(got).toBeLessThanOrEqual(2147483647)
      seen.add(got)
    }
    expect(seen.size).toBeGreaterThanOrEqual(2)
  })

  test("TestTranscribeDetectsLanguage", () => {
    expect(TEMPLATE_FILES["lab.html"]).toContain(`name="language" value="auto" data-label="Detect language" checked`)
  })

  test("TestEnglishOnlyModel", async () => {
    const u = plainUI({ noAuth: true, catalog: await catalog() })
    for (const [id, want] of Object.entries({
      "whisper-tiny.en-q8_0": true,
      "whisper-base.en": true,
      "whisper-base-q8_0": false,
      "whisper-large-v3-turbo": false,
      "english-thing": false
    }))
      expect([id, englishOnly(u.ui, id)]).toEqual([id, want])
  })

  test("TestTranscribeSendsLanguage", async () => {
    for (const [chosen, want] of Object.entries({ "": "auto", auto: "auto", es: "es" })) {
      const api = new FakeAPI()
      api.reply = answer(200, `{"text":"hi"}`)
      const u = noAuthUI(api.call)
      const form = multipartForm(chosen === "" ? [] : [["language", chosen]], [["file", "a.wav", text("RIFF")]])
      await upload(u, "/app/lab/transcribe", form.body, form.ctype)
      expect(api.bodyText).toContain(`name="language"\r\n\r\n${want}\r\n`)
    }
  })

  test("TestAssetCompression", async () => {
    const u = plainUI({ noAuth: true })
    const plain = await send(u, "GET", "/app/assets/app.css")
    const h = new Headers({ "Accept-Encoding": "br, gzip" })
    const res = await Effect.runPromise(
      u.handle({ method: "GET", url: "/app/assets/app.css", host: "127.0.0.1:2273", headers: h })
    )
    const zipped = { headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) }
    expect(plain.headers.get("Content-Encoding")).toBeNull()
    expect(zipped.headers.get("Content-Encoding")).toBe("gzip")
    expect(zipped.bytes.length).toBeLessThan(plain.body.length / 2)
    expect(zipped.headers.get("Vary")).toBe("Accept-Encoding")
    expect(plain.headers.get("Vary")).toBe("Accept-Encoding")
    expect(new TextDecoder().decode(gunzipSync(zipped.bytes))).toBe(plain.body)
  })
})

describe("labruns", () => {
  test("TestLabImageRun", async () => {
    const f = new FakeRuns("in_progress")
    const u = noAuthUI(f.call)
    const w = await post(u, "/app/lab/image", { prompt: "a paper   boat", size: "512x512" })
    expect(w.headers.get("HX-Retarget")).toBe("#lab-items")
    expect(w.headers.get("HX-Reswap")).toBe("afterbegin")
    for (const want of [
      `<li id="run-run_1"`,
      `hx-get="/app/lab/runs/run_1" hx-trigger="every 2s"`,
      "a paper boat",
      "/app/lab/runs/run_1/stop"
    ])
      expect(w.body).toContain(want)
    expect(w.body).not.toContain("<html")
    f.status = "completed"
    const done = (await get(u, "/app/lab/runs/run_1")).body
    for (const want of [
      `alt="a paper boat"`,
      `src="/app/lab/results/`,
      `download="image.png"`,
      `data-share="/app/lab/results/`
    ])
      expect(done).toContain(want)
    expect(done).not.toContain("every 2s")
    expect(done).not.toContain("Try again")
    // The result is collected once, however often the item is drawn.
    const before = count(f.calls.join("\n"), "/result")
    await get(u, "/app/lab/runs/run_1")
    expect(count(f.calls.join("\n"), "/result")).toBe(before)
    // Each tool's tray holds its own results; the landing shows the latest.
    const page = (await get(u, "/app/studio/image")).body
    expect(page).toContain(`<li id="run-run_1"`)
    expect(page).not.toContain("run-run_c")
    expect((await get(u, "/app/studio/speech")).body).not.toContain(`<li id="run-run_1"`)
    const landing = (await get(u, "/app/studio")).body
    expect(landing).toContain(`<a href="/app/studio/image#run-run_1" class="studio-tile">`)
    expect(landing).not.toContain("run_c")
    // Interrupted: Try again puts the whole prompt back.
    f.status = "interrupted"
    f.reason = "gateway_restart"
    expect((await get(u, "/app/lab/runs/run_1")).body).toContain(
      `data-fill="a paper   boat" data-fill-tab="image">Try again</button>`
    )
    const rm = await post(u, "/app/lab/runs/run_1/remove", {})
    expect(rm.status).toBe(200)
    expect(rm.body).toBe("")
    expect(f.calls[f.calls.length - 1]).toBe("DELETE /_localbase/runs/run_1")
  })

  test("TestLabRunInterrupted", async () => {
    const f = new FakeRuns("interrupted", "gateway_restart")
    const u = noAuthUI(f.call)
    const out = (await get(u, "/app/lab/runs/run_1")).body
    expect(out).toContain("LocalBase restarted before this finished")
    expect(out).not.toContain("every 2s")
    f.status = "in_progress"
    const w = await post(u, "/app/lab/runs/run_1/stop", {})
    expect(f.calls.join("\n")).toContain("POST /_localbase/runs/run_1/cancel")
    expect(w.body).toContain("Stopped.")
  })

  test("TestLabDock", async () => {
    const cat = await catalog()
    const cfg = configWith({ image: ["dreamshaper-8-lcm"] }, { image: "dreamshaper-8-lcm" })
    const u = noAuthUI(new FakeRuns("completed").call, {
      catalog: cat,
      llm: llmView(cfg),
      rootDir: installedRoot(cat, "dreamshaper-8-lcm")
    })
    const main = mainOf((await get(u, "/app/studio/image")).body)
    for (const want of [
      `aria-label="Back to Studio"`,
      `<h1 id="lab-title" class="page-title">Image</h1>`,
      `id="lab-items"`,
      `class="lab-dock" data-docked`,
      `data-open-sheet="image-shape"`,
      `data-open-sheet="image-look"`,
      `data-open-sheet="image-count"`,
      `<dialog id="image-shape" class="sheet`,
      `aria-label="Generate"`,
      `class="composer-box lab-box"`,
      `data-fill="A paper boat`
    ])
      expect(main).toContain(want)
    expect(main.indexOf(`id="lab-items"`)).toBeLessThan(main.indexOf(`class="lab-dock"`))
  })

  test("TestModelUnloadingMessage", async () => {
    const f = new FakeRuns("failed")
    const u = noAuthUI((p, m, path, ct, b) =>
      path === "/_localbase/runs/run_1"
        ? answer(
            200,
            `{"id":"run_1","target":"/v1/images/generations","status":"failed","error":{"code":"model_unloading","message":"Model is unloading."}}`
          )
        : f.call(p, m, path, ct, b)
    )
    expect((await get(u, "/app/lab/runs/run_1")).body).toContain(unloadingMessage)
    expect(apiError(answer(503, `{"error":{"code":"model_unloading","message":"x"}}`))).toBe(unloadingMessage)
  })

  test("TestStudioLanding", async () => {
    const cat = await catalog()
    const llm = llmView(configWith({ image: ["dreamshaper-8-lcm"] }))
    const p: { -readonly [K in keyof Principal]: Principal[K] } = {
      kind: "browser-session",
      id: "u",
      name: "",
      permissions: ["models:read", "models:manage", "inference:image", "inference:speech", "inference:video"]
    }
    const call: APICall = () => answer(200, `{"data":[]}`)
    const make = (rootDir: string) =>
      plainUI({ signInEnabled: true, principal: () => Effect.succeed(p), call: wrap(call), catalog: cat, llm, rootDir })
    // Selected by default but not on disk is not usable: a fresh install starts like this.
    const fresh = make(installedRoot(cat))
    let page = mainOf((await get(fresh, "/app/studio")).body)
    expect(page).toContain(`<a href="/app/models/get?filter=images" class="studio-card">`)
    expect(page).toContain("Studio needs a model")
    expect(page).toContain(`<span class="sr-only">Needs a model</span>`)
    expect(page).not.toContain(`<span class="tool-state">Needs a model`)
    page = mainOf((await get(fresh, "/app/studio/image")).body)
    expect(page).toContain("No picture model yet")
    expect(page).toContain("/app/models/get?filter=images")
    expect(page).not.toContain(`class="lab-dock"`)
    const u = make(installedRoot(cat, "dreamshaper-8-lcm"))
    const main = mainOf((await get(u, "/app/studio")).body)
    for (const want of [
      `<h1 id="studio-title" class="page-title">Studio</h1>`,
      `<a href="/app/studio/image" class="studio-card">`,
      `<a href="/app/models/get?filter=speech" class="studio-card">`,
      `<span class="tool-state">Needs a model</span>`,
      "Not on your account",
      "What you make stays here"
    ])
      expect(main).toContain(want)
    expect(main).not.toContain(`href="/app/studio/transcribe"`)
    expect(main).not.toContain("Studio needs a model")
    expect(main).not.toContain(`id="recent-title"`)
    // Someone who can't add models isn't sent to a page they can't use.
    p.permissions = ["models:read", "inference:image", "inference:speech"]
    const ask = mainOf((await get(fresh, "/app/studio")).body)
    expect(ask).toContain("No models here yet")
    expect(ask).not.toContain("/app/models/get")
    page = mainOf((await get(fresh, "/app/studio/image")).body)
    expect(page).toContain("Ask whoever runs this computer")
    expect(page).not.toContain("/app/models/get")
    p.permissions = ["models:read", "models:manage", "inference:image", "inference:speech", "inference:video"]
    // A tool without a model has no prompt or examples, only the way to get one.
    const tool = mainOf((await get(u, "/app/studio/speech")).body)
    expect(tool).toContain("No speech model yet")
    expect(tool).not.toContain("data-lab-empty")
    expect(tool).not.toContain(`class="lab-dock"`)
  })

  test("TestStudioTile", async () => {
    const f = new FakeRuns("in_progress")
    const u = noAuthUI(f.call)
    const active = (await get(u, "/app/studio/tile/run_1")).body
    expect(active).toContain(`hx-get="/app/studio/tile/run_1"`)
    expect(active).toContain("Making the image")
    expect(active).toContain(`href="/app/studio/image#run-run_1"`)
    f.status = "completed"
    const done = (await get(u, "/app/studio/tile/run_1")).body
    expect(done).not.toContain("hx-get")
    expect(done).toContain("data-result-img")
    const gone = await get(u, "/app/studio/tile/nope")
    expect(gone.status).toBe(200)
    expect(gone.body.trim()).toBe("")
  })

  test("TestLostRuns", async () => {
    const calls: Array<string> = []
    const lost = (id: string) =>
      `{"id":"${id}","target":"/v1/images/generations","status":"interrupted","reason":"gateway_restart"}`
    const cat = await catalog()
    const u = noAuthUI(
      (_p, method, path) => {
        if (method === "DELETE") calls.push(path)
        return answer(200, `{"data":[${lost("run_a")},${lost("run_b")}]}`)
      },
      {
        catalog: cat,
        llm: llmView(configWith({ image: ["dreamshaper-8-lcm"] })),
        rootDir: installedRoot(cat, "dreamshaper-8-lcm")
      }
    )
    const page = mainOf((await get(u, "/app/studio/image")).body)
    expect(page).toContain("2 earlier results didn’t finish")
    expect(page).not.toContain(`id="run-run_a"`)
    expect(page).not.toContain("Generate it again")
    expect(mainOf((await get(u, "/app/studio/speech")).body)).not.toContain("earlier result")
    const landing = mainOf((await get(u, "/app/studio")).body)
    expect(landing).not.toContain("tile-run_a")
    expect(landing).not.toContain(`id="recent-title"`)
    const clear = /id="lab-lost"[^>]*>[\s\S]*?hx-post="([^"]+)"/.exec(page)
    expect(clear?.[1]).toBe("/app/lab/clear-lost")
    const w = await post(u, "/app/lab/clear-lost", { tool: "image" })
    expect(w.status).toBe(200)
    expect(w.body.trim()).toBe("")
    expect(calls.join(",")).toBe("/_localbase/runs/run_a,/_localbase/runs/run_b")
    calls.length = 0
    await post(u, "/app/lab/clear-lost", { tool: "speech" })
    expect(calls).toEqual([])
  })

  test("TestLabRedirects", async () => {
    const u = plainUI({ noAuth: true })
    for (const [from, to] of Object.entries({
      "/app/lab": "/app/studio",
      "/app/lab?tab=speech": "/app/studio/speech",
      "/app/lab?tab=bogus": "/app/studio"
    })) {
      const w = await get(u, from)
      expect([from, w.status, w.headers.get("Location")]).toEqual([from, 302, to])
    }
    expect((await get(u, "/app/studio/bogus")).status).toBe(404)
  })

  test("TestResultImageFallback", async () => {
    const u = noAuthUI(new FakeRuns("completed").call)
    const out = (await get(u, "/app/lab/runs/run_1")).body
    expect(out).toContain(`data-result-img>`)
    expect(out).toContain(`data-result-gone hidden>`)
    expect(out).toContain("<b>Expired</b>")
    const now = Date.UTC(2026, 10, 1, 12)
    const s = 1000
    for (const [d, want] of [
      [10 * s, "just now"],
      [2 * 60 * s, "2 min ago"],
      [3 * 3600 * s, "3 h ago"],
      [50 * 3600 * s, "2 d ago"]
    ] as const)
      expect(agoText(now - d, now)).toBe(want)
    expect(agoText(0, now)).toBe("")
  })

  test("TestImageBatch", async () => {
    const f = new ImageCalls("in_progress")
    const u = noAuthUI(f.call)
    const w = await post(u, "/app/lab/image", {
      prompt: "a boat",
      shape: "portrait",
      resolution: "large",
      look: "watercolor",
      count: "4",
      seed: "100",
      negative_prompt: "people"
    })
    expect(f.bodies.length).toBe(1)
    expect(count(w.body, "image-tile image-portrait")).toBe(4)
    const b = f.bodies[0] as Record<string, unknown>
    expect([b.n, b.seed, b.size]).toEqual([4, 100, "768x1024"])
    expect(String(b.prompt).startsWith("a boat, watercolor painting")).toBe(true)
    expect(String(b.negative_prompt).startsWith("people, ")).toBe(true)
    expect(w.body).not.toContain("watercolor painting")
    expect(w.body).toContain(">a boat<")
    f.bodies = []
    await post(u, "/app/lab/image", { prompt: "x", count: "99", size: "512x512" })
    expect(f.bodies.length).toBe(1)
    expect(f.bodies[0]?.n).toBeUndefined()
    expect(f.bodies[0]?.seed).toBeDefined()
    expect(f.bodies[0]?.size).toBe("512x512")
    for (let i = 0; i < 1000; i++) {
      const s = randomSeed()
      expect(s >= 0 && s <= 2147483647 - 10).toBe(true)
    }
  })

  test("TestImageAgain", async () => {
    const f = new ImageCalls("completed")
    f.seeds = [7, 8]
    const u = noAuthUI(f.call)
    await post(u, "/app/lab/image", {
      prompt: "a boat",
      shape: "landscape",
      seed: "7",
      count: "2",
      model: "some-model"
    })
    const out = (await get(u, "/app/lab/runs/run_1")).body
    for (const want of [
      `<dialog id="view-run_1-0" class="viewer"`,
      `<dialog id="view-run_1-1" class="viewer"`,
      "<dt>Seed</dt><dd>7</dd>",
      "<dt>Seed</dt><dd>8</dd>",
      `title="The same prompt and seed">Regenerate</button>`,
      "<span>Edit</span>",
      "<span>Vary</span>",
      "<dt>Model</dt><dd>some-model</dd>",
      `data-copy-text="a boat"`,
      `data-seed="8"`,
      "A saved copy includes its prompt."
    ])
      expect(out).toContain(want)
    expect(count(out, "some-model")).toBe(2)
    for (const [mode, same] of [
      ["same", true],
      ["vary", false]
    ] as const) {
      f.bodies = []
      await post(u, "/app/lab/runs/run_1/again", { mode, picture: "1" })
      expect(f.bodies.length).toBe(1)
      const b = f.bodies[0] as Record<string, unknown>
      expect([b.prompt, b.size, b.n]).toEqual(["a boat", "768x512", undefined])
      expect(b.seed === 8).toBe(same)
    }
    const gone = await post(u, "/app/lab/runs/run_nope/again", { mode: "vary" })
    expect(gone.body).toContain("no longer available")
  })

  test("TestImageDelete", async () => {
    const f = new ImageCalls("completed")
    f.seeds = [1, 2]
    const u = noAuthUI(f.call)
    await post(u, "/app/lab/image", { prompt: "a", count: "2" })
    await get(u, "/app/lab/runs/run_1")
    let w = await post(u, "/app/lab/runs/run_1/remove", { picture: "0" })
    expect(w.body).not.toContain("view-run_1-0")
    expect(w.body).toContain("view-run_1-1")
    expect(f.calls.join(" ")).not.toContain("DELETE")
    w = await post(u, "/app/lab/runs/run_1/remove", { picture: "1" })
    expect(w.body).toBe("")
    expect(f.calls.join(" ")).toContain("DELETE /_localbase/runs/run_1")
  })

  test("TestDecisionsPage", async () => {
    const cat = await catalog()
    const cfg = configWith({ llm: ["qwen3.5-4b-q4_k_m", "clef-flash-q4_k_m"] })
    const perms = ["models:read", "models:manage", "inference:decision"]
    const p = { kind: "browser-session", id: "u", name: "", permissions: perms }
    const u = plainUI({
      signInEnabled: true,
      principal: () => Effect.succeed(p),
      catalog: cat,
      llm: llmView(cfg),
      rootDir: installedRoot(cat, "qwen3.5-4b-q4_k_m", "clef-flash-q4_k_m"),
      call: wrap(() => answer(200, `{"data":[]}`))
    })
    expect(mainOf((await get(u, "/app/studio")).body)).toContain(`<a href="/app/studio/decisions" class="studio-card">`)
    const body = (await get(u, "/app/studio/decisions")).body
    const main = mainOf(body)
    for (const want of [
      `id="decide"`,
      `name="decide-type" value="choice"`,
      `name="decide-type" value="noul"`,
      `name="decide-type" value="score"`,
      `data-open-sheet="decide-template"`,
      `name="question"`,
      `name="model" value="clef-flash-q4_k_m"`,
      `id="decide-code"`,
      `>Decide</button>`
    ])
      expect(main).toContain(want)
    expect(main).not.toContain("qwen3.5")
    expect(main).not.toContain(`data-open-sheet="lab-model"`)
    expect(body).toContain("decisions.js")
    p.permissions = ["models:read"]
    const denied = mainOf((await get(u, "/app/studio/decisions")).body)
    expect(denied).toContain("Your access does not include decisions.")
    expect(denied).not.toContain(`id="decide"`)
    p.permissions = perms
    cfg.selected.llm = ["qwen3.5-4b-q4_k_m"]
    const none = mainOf((await get(u, "/app/studio/decisions")).body)
    expect(none).toContain("No decision model yet")
    expect(none).not.toContain(`id="decide"`)
    expect(mainOf((await get(u, "/app/studio")).body)).toContain(`href="/app/models/get?filter=decisions"`)
  })

  test("TestImageEdit", async () => {
    const cat = await catalog()
    const plain = "dreamshaper-8-lcm"
    const capable = "juggernaut-xl-v9"
    let posts: Array<string> = []
    let form: ReturnType<typeof readMultipart> | undefined
    let status = "completed"
    const call: APICall = (_p, method, path, ctype, body) => {
      if (method === "GET" && path === "/_localbase/runs/run_e") {
        return answer(200, `{"id":"run_e","target":"/v1/images/edits","status":"${status}"}`)
      }
      if (method === "GET" && path === "/_localbase/runs/run_e/result") {
        return answer(200, `{"data":[{"b64_json":"${b64(testPNG(8, 8))}"}]}`)
      }
      if (method === "GET") return answer(200, `{"object":"list","data":[]}`)
      posts.push(path)
      form = readMultipart(ctype, body ?? new Uint8Array())
      return answer(202, `{"id":"run_e","target":"/v1/images/edits","status":"queued"}`)
    }
    const deps = (...ids: Array<string>) => ({
      catalog: cat,
      llm: llmView(configWith({ image: ids })),
      rootDir: installedRoot(cat, ...ids)
    })
    const u = noAuthUI(call, deps(plain, capable))
    const page = mainOf((await get(u, "/app/studio/image")).body)
    expect(page).not.toContain(`id="image-needs-edit"`)
    for (const [id, want] of [
      [plain, false],
      [capable, true]
    ] as const) {
      const radio = new RegExp(`<input type="radio" name="model" value="${id}"[^>]*>`).exec(page)?.[0] ?? ""
      expect(radio).not.toBe("")
      expect(radio.includes("data-edits")).toBe(want)
    }
    const owner = "no-auth"
    const picture = testPNG(512, 768)
    const source = results(u.ui).put(owner, "image/png", picture)
    const item = (
      await post(u, "/app/lab/image", {
        prompt: "the same boat",
        model: capable,
        source,
        change: "little",
        look: "watercolor",
        shape: "square",
        count: "2",
        seed: "7"
      })
    ).body
    expect(posts).toEqual(["/_localbase/runs/v1/images/edits"])
    if (form === undefined || !("form" in form)) throw new Error("no form")
    const f = form.form
    const value = (name: string) => (f.get(name)?.length === 1 ? (f.get(name)?.[0]?.value ?? "") : "")
    expect([
      value("model"),
      value("strength"),
      value("size"),
      value("seed"),
      value("n"),
      value("response_format")
    ]).toEqual([capable, "0.35", "512x768", "7", "2", "b64_json"])
    expect(value("prompt").startsWith("the same boat, watercolor")).toBe(true)
    const files = f.get("image") ?? []
    expect(files.length).toBe(1)
    expect(files[0]?.file).toEqual(picture)
    expect(item).toContain(`id="run-run_e"`)
    // Vary edits the same picture again.
    posts = []
    await post(u, "/app/lab/runs/run_e/again", { mode: "vary" })
    expect(posts).toEqual(["/_localbase/runs/v1/images/edits"])
    // Everything that repeats an edit starts from the same picture while it is kept.
    status = "failed"
    let out = (await get(u, "/app/lab/runs/run_e")).body
    status = "completed"
    expect(out).toContain(`data-edit-picture="/app/lab/results/${source}"`)
    const done = (await get(u, "/app/lab/runs/run_e")).body
    expect(done).toContain(`data-from="/app/lab/results/${source}"`)
    expect(done).toContain("viewer-from")
    expect(done).toContain("Edited")
    // None of these should reach the API.
    posts = []
    for (const [v, want] of [
      [{ prompt: "x", model: plain, source }, "can’t edit pictures"],
      [{ prompt: "x", model: capable, source: "00000000000000000000000000000000" }, "no longer here"],
      [
        { prompt: "x", model: capable, source: results(u.ui).put("someone-else", "image/png", picture) },
        "no longer here"
      ]
    ] as const) {
      expect((await post(u, "/app/lab/image", v)).body).toContain(want)
      expect(posts).toEqual([])
    }
    // Once the picture has gone, nothing that repeats the edit quietly makes a new picture instead.
    results(u.ui).drop(source)
    out = (await post(u, "/app/lab/runs/run_e/again", { mode: "vary" })).body
    expect(out).toContain("no longer here")
    expect(posts).toEqual([])
    const gone = (await get(u, "/app/lab/runs/run_e")).body
    expect(gone).not.toContain("data-reuse")
    expect(gone).not.toContain("viewer-from")
    expect(gone).toContain("Edited")
    status = "failed"
    expect((await get(u, "/app/lab/runs/run_e")).body).not.toContain("Try again")
    // With no model that can, the page says so, and how to get one.
    const alone = noAuthUI(call, deps(plain))
    const none = mainOf((await get(alone, "/app/studio/image")).body)
    expect(none).toContain(`id="image-needs-edit"`)
    expect(none).toContain("/app/models/get?filter=images")
    expect(none).not.toContain("data-edits")
  })
})
