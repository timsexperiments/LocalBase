// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Pictures and videos made in the Studio, over a runs API that keeps what it was asked for. */
import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { readMultipart } from "../../src/gateway/httpx/multipart.ts"
import { Req } from "../../src/web/http.ts"
import { RESULT_BYTES, RESULT_BYTES_EACH, RESULT_LIMIT, RESULT_TTL, ResultStore, results } from "../../src/web/lab.ts"
import { LabNotes, NOTE_LIMIT, decodeRun, labItem, notesOf } from "../../src/web/labruns.ts"
import { run } from "../library/helpers.ts"
import { type APICall, type AppOptions, base64, bytes, computer, expectText, openApp, person } from "./harness.ts"

interface Run {
  readonly id: string
  readonly target?: string
  status: string
  reason?: string
  error?: object
}

const RUNS = "/_localbase/runs"

/** The Studio over runs that start queued; `runs` holds them, and a finished one has a picture for each seed. */
const openStudio = (options: AppOptions = {}) => {
  const runs = new Map<string, Run>()
  const seeds: Array<number> = []
  const add = (rest: Partial<Run> = {}): Run => {
    const made = { id: `run_${runs.size + 1}`, target: "/v1/images/generations", status: "queued", ...rest }
    runs.set(made.id, made)
    return made
  }
  const find = ({ path }: APICall) => runs.get(path.slice(RUNS.length + 1).split("/")[0]!)
  const app = openApp({
    ...options,
    api: {
      [`GET ${RUNS}`]: (call) => {
        if (call.path === RUNS) return { data: [...runs.values()] }
        const found = find(call)
        if (found === undefined) return [404, { error: { message: "not found" } }]
        const pictures = seeds.length === 0 ? [{}] : seeds.map((seed) => ({ seed }))
        return call.path.endsWith("/result") ? { data: pictures.map((p) => ({ ...p, b64_json: base64(PNG) })) } : found
      },
      [`POST ${RUNS}/v1/`]: ({ path }) => [202, add({ target: path.slice(RUNS.length) })],
      [`POST ${RUNS}/`]: (call) => {
        find(call)!.status = "cancelled"
        return {}
      },
      ...options.api
    }
  })
  return { ...app, runs, seeds, add }
}

/** The start of a PNG: enough to read its size from. */
const png = (width: number, height: number): Uint8Array => {
  const header = Buffer.from("\x89PNG\r\n\x1a\n\0\0\0\rIHDR".padEnd(33, "\0"), "latin1")
  header.writeUInt32BE(width, 16)
  header.writeUInt32BE(height, 20)
  return new Uint8Array(header)
}
const PNG = png(8, 8)

const GENERATE = "/app/lab/image"

describe("a picture", () => {
  test("is followed from its form to its result, kept in its own tool, and collected once", async () => {
    const studio = openStudio()
    const started = await studio.post(GENERATE, { prompt: "a paper   <boat>" })
    expect(started.headers.get("HX-Retarget")).toBe("#lab-items")
    expectText(started.body, [`hx-get="/app/lab/runs/run_1" hx-trigger="every 2s"`, "a paper &lt;boat&gt;"])
    studio.runs.get("run_1")!.status = "completed"
    const page = "/app/lab/runs/run_1"
    expectText(
      (await studio.get(page)).body,
      [`src="/app/lab/results/`, `download="image.png"`, `data-announce="The picture is ready."`],
      ["every 2s"]
    )
    await studio.get(page)
    expect(studio.api.calls.filter((c) => c.path.endsWith("/result"))).toHaveLength(1)
    expectText((await studio.get("/app/studio/image")).main, [`id="run-run_1"`])
    expectText((await studio.get("/app/studio/speech")).main, [], [`id="run-run_1"`])
    expectText((await studio.get("/app/studio")).main, [`href="/app/studio/image#run-run_1"`])
    expectText((await studio.get("/app/studio/tile/run_1")).body, ["data-result-img"], ["hx-get"])
    expect((await studio.post(`${page}/remove`)).body).toBe("")
    expect(studio.api.last).toMatchObject({ method: "DELETE", path: `${RUNS}/run_1` })
  })

  test.each<[string, Partial<Run>, Array<string>]>([
    ["interrupted", { status: "interrupted", reason: "gateway_restart" }, ["LocalBase restarted", "Try again"]],
    ["failed", { status: "failed", error: { code: 500, message: "It <stopped>." } }, ["It &lt;stopped&gt;."]],
    ["unloading", { status: "failed", error: { code: "model_unloading", message: "x" } }, ["being unloaded"]]
  ])("that was %s says why", async (_, state, says) => {
    const studio = openStudio()
    await studio.post(GENERATE, { prompt: "a boat" })
    Object.assign(studio.runs.get("run_1")!, state)
    expectText((await studio.get("/app/lab/runs/run_1")).body, says, ["every 2s"])
  })

  test("is stopped through the API", async () => {
    const studio = openStudio()
    studio.add({ status: "in_progress" })
    expectText((await studio.post("/app/lab/runs/run_1/stop")).body, ["Stopped."])
    expect(studio.api.changes[0]).toMatchObject({ method: "POST", path: `${RUNS}/run_1/cancel` })
  })

  test.each<[string, Record<string, string>, { n?: number } & Record<string, unknown>]>([
    [
      "a look, a shape and a batch",
      {
        shape: "portrait",
        resolution: "large",
        look: "watercolor",
        count: "4",
        seed: "100",
        negative_prompt: "people"
      },
      { n: 4, seed: 100, size: "768x1024", prompt: expect.stringMatching(/^a boat, watercolor painting/) }
    ],
    ["more than a batch may be", { count: "99", size: "512x512" }, { size: "512x512" }],
    ["a seed it picks", { seed: " " }, { seed: expect.any(Number) }],
    ["steps as a number", { steps: "007" }, { steps: 7 }]
  ])("asks for %s", async (_, form, { n, ...sent }) => {
    const studio = openStudio()
    await studio.post(GENERATE, { prompt: "a boat", ...form })
    expect(studio.api.sent).toMatchObject([sent])
    expect(studio.api.sent[0]?.n).toBe(n)
  })

  test.each([
    ["seed", "1.5", "seed must be a whole number."],
    ["steps", "-3", "steps must be a whole number."]
  ])("with %s %s is not asked for", async (name, value, says) => {
    const studio = openStudio()
    expectText((await studio.post(GENERATE, { prompt: "a", [name]: value })).body, [says])
    expect(studio.api.changes).toEqual([])
  })

  test("picks a different seed each time", async () => {
    const studio = openStudio()
    for (let i = 0; i < 8; i++) await studio.post(GENERATE, { prompt: "a" })
    expect(new Set(studio.api.sent.map((s) => s.seed)).size).toBeGreaterThan(1)
  })

  test("of a batch is made again with its own seed, varied with another, or removed alone", async () => {
    const studio = openStudio()
    studio.seeds.push(7, 8)
    await studio.post(GENERATE, { prompt: "a boat", shape: "landscape", seed: "7", count: "2" })
    studio.runs.get("run_1")!.status = "completed"
    await studio.get("/app/lab/runs/run_1")
    studio.api.clear()
    for (const mode of ["same", "vary"]) await studio.post("/app/lab/runs/run_1/again", { mode, picture: "1" })
    const [same, vary] = studio.api.sent
    expect(same).toMatchObject({ prompt: "a boat", size: "768x512", seed: 8 })
    expect(vary).toMatchObject({ prompt: "a boat", size: "768x512" })
    expect(vary!.seed).not.toBe(8)
    expectText((await studio.post("/app/lab/runs/run_nope/again", { mode: "vary" })).body, ["no longer available"])
    const left = await studio.post("/app/lab/runs/run_1/remove", { picture: "0" })
    expectText(left.body, ["view-run_1-1"], ["view-run_1-0"])
    expect(studio.api.last.method).not.toBe("DELETE")
    await studio.post("/app/lab/runs/run_1/remove", { picture: "1" })
    expect(studio.api.last.method).toBe("DELETE")
  })

  test("lost to a restart is counted, and cleared from its own tool only", async () => {
    const image = "dreamshaper-8-lcm"
    const studio = openStudio(await computer({ installed: [image], selected: { image: [image] } }))
    for (const id of ["run_a", "run_b"]) studio.add({ id, status: "interrupted", reason: "gateway_restart" })
    expectText((await studio.get("/app/studio/image")).main, ["2 earlier results didn’t finish"], [`id="run-run_a"`])
    await studio.post("/app/lab/clear-lost", { tool: "speech" })
    expect(studio.api.changes).toEqual([])
    await studio.post("/app/lab/clear-lost", { tool: "image" })
    expect(studio.api.changes.map((c) => `${c.method} ${c.path}`)).toEqual([
      `DELETE ${RUNS}/run_a`,
      `DELETE ${RUNS}/run_b`
    ])
  })
})

describe("an edit", () => {
  const PLAIN = "dreamshaper-8-lcm"
  const EDITOR = "juggernaut-xl-v9"
  const both = computer({ installed: [PLAIN, EDITOR], selected: { image: [PLAIN, EDITOR] } })
  const owner = "no-auth"
  const edit = { prompt: "the same boat", model: EDITOR, change: "little", shape: "square", count: "2", seed: "7" }

  const openEditor = async () => {
    const studio = openStudio(await both)
    const picture = png(512, 768)
    const source = results(studio.ui).put(owner, "image/png", picture)
    return { studio, picture, source }
  }

  test("sends the kept picture at its own size, and starts from it again", async () => {
    const { studio, picture, source } = await openEditor()
    await studio.post(GENERATE, { ...edit, source })
    const { path, contentType, body } = studio.api.last
    expect(path).toBe(`${RUNS}/v1/images/edits`)
    const read = readMultipart(contentType, body)
    if (!("form" in read)) throw new Error("no form")
    const value = (name: string) => read.form.get(name)?.map((v) => v.value)
    expect(["model", "strength", "size", "seed", "n"].map(value)).toEqual([
      [EDITOR],
      ["0.35"],
      ["512x768"],
      ["7"],
      ["2"]
    ])
    expect(read.form.get("image")?.map((v) => v.file)).toEqual([picture])
    studio.runs.get("run_1")!.status = "completed"
    expectText((await studio.get("/app/lab/runs/run_1")).body, [`data-from="/app/lab/results/${source}"`])
    await studio.post("/app/lab/runs/run_1/again", { mode: "vary" })
    expect(studio.api.last.path).toBe(`${RUNS}/v1/images/edits`)
  })

  test("never becomes a new picture instead, and never uses someone else's", async () => {
    const { studio, picture, source } = await openEditor()
    const theirs = results(studio.ui).put("someone-else", "image/png", picture)
    for (const [form, says] of [
      [{ ...edit, model: PLAIN, source }, "can’t edit pictures"],
      [{ ...edit, source: "0".repeat(32) }, "no longer here"],
      [{ ...edit, source: theirs }, "no longer here"]
    ] as const)
      expectText((await studio.post(GENERATE, form)).body, [says])
    expect(studio.api.changes).toEqual([])
    await studio.post(GENERATE, { ...edit, source })
    studio.api.clear()
    results(studio.ui).drop(source)
    expectText((await studio.post("/app/lab/runs/run_1/again", { mode: "vary" })).body, ["no longer here"])
    expect(studio.api.changes).toEqual([])
    studio.runs.get("run_1")!.status = "failed"
    expectText((await studio.get("/app/lab/runs/run_1")).body, [], ["Try again", "data-reuse"])
  })

  test("is offered only with a model that can", async () => {
    const able = (await openStudio(await both).get("/app/studio/image")).main
    const editors = [...able.matchAll(/name="model" value="([^"]+)"[^>]*data-edits/g)].map((m) => m[1])
    expect(editors).toEqual([EDITOR])
    const unable = openStudio(await computer({ installed: [PLAIN], selected: { image: [PLAIN] } }))
    expectText((await unable.get("/app/studio/image")).main, [`id="image-needs-edit"`], ["data-edits"])
  })
})

describe("a video", () => {
  const MODEL = "fastwan2.2-ti2v-5b-q6_k"
  const SPEECH_TO_VIDEO = "wan2.2-s2v-14b-fp8"
  const ID = "6f1c2c3e-8a7b-4c1d-9e2f-0123456789ab"
  const VIDEOS = "/v1/videos"
  const page = `/app/lab/video/${ID}`

  const openVideos = async () => {
    const job = { id: ID, status: "queued", created_at: Math.trunc(Date.now() / 1000) } as Record<string, unknown>
    const app = openApp({
      ...(await computer({ installed: [MODEL, SPEECH_TO_VIDEO], selected: { video: [MODEL, SPEECH_TO_VIDEO] } })),
      api: { [`POST ${VIDEOS}`]: [202, job], [`GET ${VIDEOS}`]: () => job }
    })
    const picture = bytes("\x89PNGfake")
    const made = await app.upload(
      "/app/lab/video",
      { model: MODEL, prompt: "a boat" },
      { input_reference: ["start.png", picture] }
    )
    return { app, job, made, sent: { prompt: "a boat", model: MODEL, input_reference: base64(picture) } }
  }

  test("starts from a picture at the model's size, and is followed until it plays", async () => {
    const { app, job, made, sent } = await openVideos()
    expect(app.api.changes[0]).toMatchObject({
      path: VIDEOS,
      json: { ...sent, width: 480, height: 832, frames: 81, fps: 16 }
    })
    expectText(made.body, [`hx-get="${page}"`, "Waiting for its turn", "a boat"])
    job.status = "in_progress"
    expectText((await app.get("/app/studio/video")).main, ["Making the video", `value="${MODEL}"`], [SPEECH_TO_VIDEO])
    expect((await app.get("/app/lab/active")).body).toContain(`"video":1`)
    Object.assign(job, { status: "completed", content_type: "video/mp4", bytes: 10 })
    expectText((await app.get(page)).body, [`src="${page}/content`], ["every 2s"])
  })

  test("that failed says why, and tries again with the same words and picture", async () => {
    const { app, job, sent } = await openVideos()
    Object.assign(job, { status: "failed", error: { code: "insufficient_memory", message: "x" } })
    expectText((await app.get(page)).body, ["isn’t enough free memory", "Try again", "/app/models/running"])
    app.api.clear()
    await app.post(`${page}/again`)
    expect(app.api.sent).toMatchObject([sent])
    app.api.replies[`POST ${VIDEOS}`] = [429, { error: { code: "video_job_busy", message: "x" } }]
    expectText((await app.post(`${page}/again`)).body, ["One video at a time"])
  })

  test("is removed through the API, and gone from the tray", async () => {
    const { app } = await openVideos()
    await app.post(`${page}/remove`)
    expect(app.api.last).toMatchObject({ method: "DELETE", path: `${VIDEOS}/${ID}` })
    expectText((await app.get("/app/studio/video")).main, [], [`id="run-`])
  })
})

describe("what the Studio keeps", () => {
  const MIB = 1 << 20
  const put = (store: ResultStore, owner: string, mib: number) =>
    store.put(owner, "audio/wav", new Uint8Array(mib * MIB))

  test("is limited for each person and in all, oldest first", () => {
    const store = new ResultStore()
    const other = put(store, "b", 50)
    const first = put(store, "a", 50)
    put(store, "a", 50)
    put(store, "a", 50)
    expect([store.get("a", first), store.get("b", other) === undefined]).toEqual([undefined, false])
    expect(store.each.get("a")).toBeLessThanOrEqual(RESULT_BYTES_EACH)
    put(store, "c", 120)
    expect(store.bytes).toBeLessThanOrEqual(RESULT_BYTES)
    for (let i = 0; i < RESULT_LIMIT + 5; i++) store.put("a", "image/png", bytes("x"))
    expect(store.items.size).toBe(RESULT_LIMIT)
  })

  test("goes once it is too old", () => {
    const store = new ResultStore()
    const old = put(store, "a", 1)
    store.items.set(old, { ...store.items.get(old)!, at: Date.now() - RESULT_TTL - 1 })
    store.put("a", "image/png", bytes("x"))
    expect([store.items.has(old), store.bytes]).toEqual([false, 1])
  })

  test("counts its notes", () => {
    const notes = new LabNotes()
    for (let i = 0; i <= NOTE_LIMIT; i++) notes.put("a", `run${i}`, "words")
    expect([notes.items.size, notes.get("a", `run${NOTE_LIMIT}`) === undefined]).toEqual([NOTE_LIMIT, false])
  })
})

describe("collecting results", () => {
  const as = (id: string) => {
    const request = new Req({ method: "GET", url: "/", host: "127.0.0.1", headers: new Headers() })
    request.principal = { ...person([]), id }
    return request
  }
  const completed = (id: string) => decodeRun({ id, target: "/v1/images/generations", status: "completed" })!
  const result = { data: [{ b64_json: base64(PNG) }] }

  test("happens once however many tabs ask at the same moment", async () => {
    const { ui, api } = openApp({ api: { [`GET ${RUNS}/`]: result } })
    notesOf(ui).put("a", "run1", "a boat")
    const views = await run(
      Effect.all(
        Array.from({ length: 8 }, () => labItem(ui, as("a"), completed("run1"))),
        { concurrency: "unbounded" }
      )
    )
    expect(views.map((v) => v.Pictures?.length)).toEqual(Array(8).fill(1))
    expect(api.calls).toHaveLength(1)
  })

  test("of one slow run doesn't hold up another", async () => {
    const released = Promise.withResolvers<object>()
    const { ui } = openApp({ api: { [`GET ${RUNS}/slow`]: () => released.promise, [`GET ${RUNS}/fast`]: result } })
    for (const id of ["slow", "fast"]) notesOf(ui).put(id, id, "x")
    const slow = Effect.runFork(labItem(ui, as("slow"), completed("slow")))
    const fast = await run(labItem(ui, as("fast"), completed("fast")).pipe(Effect.timeout("2 seconds")))
    expect(fast.Pictures).toHaveLength(1)
    released.resolve(result)
    expect((await run(Fiber.join(slow))).Pictures).toHaveLength(1)
  })
})
