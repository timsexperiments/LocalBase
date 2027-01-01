// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Pictures and videos made in the Studio, over a runs API that keeps what it was asked for. */
import { describe, expect, test } from "bun:test"
import { closeSync, openSync, writeSync } from "node:fs"
import { join } from "node:path"
import { Effect, Fiber } from "effect"
import { readMultipart } from "../../src/gateway/httpx/multipart.ts"
import { Req } from "../../src/web/http.ts"
import { RESULT_BYTES, RESULT_BYTES_EACH, RESULT_LIMIT, RESULT_TTL, ResultStore, results } from "../../src/web/lab.ts"
import { LabNotes, NOTE_LIMIT, decodeRun, labItem, notesOf } from "../../src/web/labruns.ts"
import { TRANSCRIPT_LINES } from "../../src/web/labtranscript.ts"
import type { Voice } from "../../src/voices/voices.ts"
import { run } from "../library/helpers.ts"
import {
  type APICall,
  type AppOptions,
  type Reply,
  base64,
  bytes,
  computer,
  expectText,
  openApp,
  person
} from "./harness.ts"

interface Run {
  readonly id: string
  readonly target?: string
  status: string
  reason?: string
  error?: object
  createdAt?: string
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
      [`src="/app/lab/results/`, `download="a paper boat.png"`, `data-announce="The picture is ready."`],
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
    ["seed", "1.5", "whole number up to"],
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

  test("of a batch is made again with its own seed or another, or removed alone", async () => {
    const studio = openStudio()
    studio.seeds.push(7, 8)
    await studio.post(GENERATE, { prompt: "a boat", shape: "landscape", seed: "7", count: "2" })
    studio.runs.get("run_1")!.status = "completed"
    await studio.get("/app/lab/runs/run_1")
    studio.api.clear()
    for (const mode of ["same", "new"]) await studio.post("/app/lab/runs/run_1/again", { mode, picture: "1" })
    const [same, another] = studio.api.sent
    expect(same).toMatchObject({ prompt: "a boat", size: "768x512", seed: 8 })
    expect(another).toMatchObject({ prompt: "a boat", size: "768x512" })
    expect(another!.seed).not.toBe(8)
    expectText((await studio.post("/app/lab/runs/run_nope/again", { mode: "new" })).body, ["no longer available"])
    const left = await studio.post("/app/lab/runs/run_1/remove", { picture: "0" })
    expectText(left.body, ["view-run_1-1"], ["view-run_1-0"])
    expect(studio.api.last.method).not.toBe("DELETE")
    await studio.post("/app/lab/runs/run_1/remove", { picture: "1" })
    expect(studio.api.last.method).toBe("DELETE")
  })

  /** A picture's own bytes, so that each can be told from the others. */
  const shot = (n: number) => new Uint8Array([...PNG, n])

  /** Thirteen finished batches of four: more than is kept at once. */
  const openMany = async (answer: (run: string) => Reply | undefined = () => undefined) => {
    const asked: Array<string> = []
    const studio = openStudio({
      api: {
        [`GET ${RUNS}/`]: ({ path }) => {
          const [id = "", result] = path.slice(RUNS.length + 1).split("/")
          const found = studio.runs.get(id)
          if (found === undefined) return [404, {}]
          if (result === undefined) return found
          asked.push(id)
          const data = [0, 1, 2, 3].map((i) => ({ b64_json: base64(shot(Number(id.slice(4)) * 4 + i)) }))
          return answer(id) ?? { data }
        }
      }
    })
    const show = async (id: string) => (await studio.get(`/app/lab/runs/${id}`)).body
    const picturesIn = (body: string) => [
      ...new Set([...body.matchAll(/<img src="(\/app\/lab\/results\/\w+)"/g)].map((m) => m[1]!))
    ]
    for (let n = 1; n <= 13; n++) {
      await studio.post(GENERATE, { prompt: "a boat", count: "4" })
      studio.runs.get(`run_${n}`)!.status = "completed"
      await show(`run_${n}`)
    }
    return { studio, asked, show, picturesIn }
  }

  test("fetched again never pushes out what can't be", async () => {
    const { studio, show, picturesIn } = await openMany()
    const store = results(studio.ui)
    const speech = store.put("no-auth", "audio/wav", bytes("RIFF"))
    const all: Array<string> = []
    for (let n = 1; n <= 13; n++) all.push(...picturesIn(await show(`run_${n}`)))
    expect(all).toHaveLength(52)
    for (const address of [...all, ...all]) expect((await studio.get(address)).status).toBe(200)
    expect(store.get("no-auth", speech)).toBeDefined()
    expect(store.each.get("no-auth")?.count).toBe(RESULT_LIMIT)
  })

  test("is said to be gone when only some of its batch are left", async () => {
    const { studio, show, picturesIn } = await openMany()
    const addresses = picturesIn(await show("run_13"))
    const note = notesOf(studio.ui).items.get("run_13")!
    results(studio.ui).drop(note.data.pictures[0]!.ID)
    studio.api.replies[`GET ${RUNS}/run_13/result`] = [404, {}]
    expect((await studio.get(addresses[0]!)).status).toBe(404)
    const body = await show("run_13")
    expectText(body, ["Some of these pictures are no longer available."])
    expect(picturesIn(body)).toEqual(addresses.slice(1))
  })

  test("is gone from its address as soon as it is removed, alone or with its batch", async () => {
    const { studio, asked, show, picturesIn } = await openMany()
    const addresses = picturesIn(await show("run_13"))
    const statuses = () => Promise.all(addresses.map(async (a) => (await studio.get(a)).status))
    asked.length = 0
    await studio.post("/app/lab/runs/run_13/remove", { picture: "1" })
    expect(await statuses()).toEqual([200, 404, 200, 200])
    studio.api.replies[`DELETE ${RUNS}/run_13`] = [503, {}]
    expect((await studio.post("/app/lab/runs/run_13/remove")).status).toBe(503)
    expect(await statuses()).toEqual([200, 404, 200, 200])
    studio.api.replies[`DELETE ${RUNS}/run_13`] = {}
    expect((await studio.post("/app/lab/runs/run_13/remove")).body).toBe("")
    expect(await statuses()).toEqual([404, 404, 404, 404])
    expect(asked).toEqual([])
  })

  test("pushed out by newer ones is fetched again at its own address, once for its batch", async () => {
    const { studio, asked, show, picturesIn } = await openMany()
    const addresses = picturesIn(await show("run_1"))
    asked.length = 0
    const got = await Promise.all(addresses.map((a) => studio.get(a)))
    expect(got.map((g) => [g.status, new Uint8Array(g.raw)])).toEqual([4, 5, 6, 7].map((n) => [200, shot(n)]))
    expect(asked).toEqual(["run_1"])
    // Listing the results asks for none of them.
    await studio.get("/app/studio/image")
    await studio.get("/app/studio")
    expect(asked).toEqual(["run_1"])
  })

  test("that was removed isn't fetched again, nor somebody else's", async () => {
    const { studio, asked, show, picturesIn } = await openMany()
    const [removed, other] = picturesIn(await show("run_1")) as [string, string]
    await studio.post("/app/lab/runs/run_1/remove", { picture: "0" })
    asked.length = 0
    expect((await studio.get(removed)).status).toBe(404)
    expect(asked).toEqual([])
    expect((await studio.get(other)).status).toBe(200)
    expect((await studio.get(removed)).status).toBe(404)
    expect(picturesIn(await show("run_1"))).not.toContain(removed)
    const { items } = notesOf(studio.ui)
    items.set("run_2", { ...items.get("run_2")!, owner: "someone-else" })
    const theirs = items.get("run_2")!.data.pictures[0]!.URL
    asked.length = 0
    expect([(await studio.get(theirs)).status, asked]).toEqual([404, []])
  })

  test("whose run has no result left says that it is gone, and isn't asked for again", async () => {
    const { studio, asked, show, picturesIn } = await openMany()
    const [address] = picturesIn(await show("run_1")) as [string]
    studio.api.replies[`GET ${RUNS}/run_1/result`] = () => {
      asked.push("run_1")
      return [409, { error: { code: "run_result_unavailable" } }]
    }
    asked.length = 0
    expect((await studio.get(address)).status).toBe(404)
    expect((await studio.get(address)).status).toBe(404)
    expectText(await show("run_1"), ["The result is no longer available."], ["<img", "/app/lab/results/"])
    expect(asked).toEqual(["run_1"])
  })

  test("that can't be fetched for a moment is not said to be gone", async () => {
    let down = false
    const { studio, asked, show, picturesIn } = await openMany(() => (down ? [503, {}] : undefined))
    const [address] = picturesIn(await show("run_1")) as [string]
    down = true
    asked.length = 0
    expect((await studio.get(address)).status).toBe(503)
    expect(asked).toEqual(["run_1"])
    const edit = { prompt: "a boat", source: address.split("/").pop()! }
    expectText((await studio.post(GENERATE, edit)).body, ["couldn’t be loaded. Try again."])
    down = false
    expect((await studio.get(address)).status).toBe(200)
  })

  test.each([
    ["/v1/images/generations", "run-run_1"],
    ["/v1/audio/transcriptions", "run-run_1"]
  ])("or words that can't be fetched at first can be tried again: %s", async (target, item) => {
    let status = 503
    const studio = openStudio({
      api: {
        [`GET ${RUNS}/run_1/result`]: () =>
          status === 200 ? { text: "Hello there", data: [{ b64_json: base64(PNG) }] } : [status, {}]
      }
    })
    studio.add({ target, status: "completed" })
    const page = "/app/lab/runs/run_1"
    const button = `hx-get="${page}" hx-target="#${item}"`
    expectText((await studio.get(page)).body, ["couldn’t be loaded", button], ["no longer", "every 2s", "<img"])
    // An error is not swapped in, so the item stays.
    studio.api.replies[`GET ${RUNS}/run_1`] = [503, {}]
    expect((await studio.get(page)).status).toBe(503)
    studio.api.replies[`GET ${RUNS}/run_1`] = [404, {}]
    const left = await studio.get(page)
    expect([left.status, left.body]).toEqual([200, ""])
    delete studio.api.replies[`GET ${RUNS}/run_1`]
    status = 404
    expectText((await studio.get(page)).body, ["no longer available"], [button])
    status = 200
    expectText((await studio.get(page)).body, [], ["couldn’t be loaded", "no longer available"])
  })

  test("on the Studio's first page comes before runs that came to nothing", async () => {
    const studio = openStudio()
    for (const [i, status] of [
      "completed",
      "failed",
      "in_progress",
      "cancelled",
      ...Array(5).fill("failed")
    ].entries()) {
      studio.add({ status, createdAt: new Date(Date.now() - 60_000 + i * 1000).toISOString() })
    }
    const { main } = await studio.get("/app/studio")
    const tiles = [...main.matchAll(/id="tile-run_(\d)"/g)].map((m) => Number(m[1]))
    expect(tiles).toEqual([3, 1, 9, 8, 7, 6])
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

  test("and the large resolution are offered only where the model makes them", async () => {
    const { studio } = await openEditor()
    const { main } = await studio.get("/app/studio/image")
    const large = [...main.matchAll(/name="model" value="([^"]+)"[^>]*data-large/g)].map((m) => m[1])
    expect(large).toEqual([EDITOR])
    for (const model of [PLAIN, EDITOR]) {
      await studio.post(GENERATE, { prompt: "a boat", model, shape: "square", resolution: "large" })
    }
    expect(studio.api.sent.map((s) => s.size)).toEqual(["512x512", "1024x1024"])
  })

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
    await studio.post("/app/lab/runs/run_1/again", { mode: "new" })
    expect(studio.api.last.path).toBe(`${RUNS}/v1/images/edits`)
  })

  test("of a picture above the model's largest is scaled down", async () => {
    const { studio } = await openEditor()
    const source = results(studio.ui).put(owner, "image/png", png(2048, 2048))
    await studio.post(GENERATE, { ...edit, source })
    const read = readMultipart(studio.api.last.contentType, studio.api.last.body)
    expect("form" in read && read.form.get("size")?.map((v) => v.value)).toEqual(["1024x1024"])
  })

  test("starts from a picture of one's own, kept without what else its file says", async () => {
    const chunk = (type: string, data: Uint8Array) => {
      const head = Buffer.alloc(8)
      head.writeUInt32BE(data.length)
      head.write(type, 4, "latin1")
      return Buffer.concat([head, data, Buffer.alloc(4)])
    }
    const size = (width: number, height: number) => {
      const b = Buffer.alloc(13)
      b.writeUInt32BE(width)
      b.writeUInt32BE(height, 4)
      return b
    }
    const file = (width: number, height: number, ...extra: ReadonlyArray<Buffer>) =>
      new Uint8Array(
        Buffer.concat([
          PNG.subarray(0, 8),
          chunk("IHDR", size(width, height)),
          ...extra,
          chunk("IDAT", bytes("pixels")),
          chunk("IEND", bytes(""))
        ])
      )
    const { studio } = await openEditor()
    const add = async (picture: Uint8Array | string) => {
      const answer = await studio.upload("/app/lab/image/source", {}, { picture: ["me.png", picture] })
      return { status: answer.status, ...(JSON.parse(answer.body) as { url?: string; error?: string }) }
    }
    const { url } = await add(file(640, 896, chunk("eXIf", bytes("GPS 52.37")), chunk("tEXt", bytes("Author"))))
    const source = url!.split("/").pop()!
    const kept = file(640, 896)
    expect(results(studio.ui).get(owner, source)?.body).toEqual(kept)
    await studio.post(GENERATE, { ...edit, source })
    const read = readMultipart(studio.api.last.contentType, studio.api.last.body)
    expect("form" in read && read.form.get("image")?.map((v) => v.file)).toEqual([kept])
    for (const bad of ["GIF89a", file(4096, 64), file(0, 64), kept.slice(0, -4)]) {
      expect(await add(bad)).toEqual({ status: 400, error: expect.stringContaining("could not be used") })
    }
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
    expectText((await studio.post("/app/lab/runs/run_1/again", { mode: "new" })).body, ["no longer here"])
    expect(studio.api.changes).toEqual([])
    studio.runs.get("run_1")!.status = "failed"
    expectText((await studio.get("/app/lab/runs/run_1")).body, [], ["Try again", "data-reuse"])
  })

  test("is offered only with a model that can, as are words to avoid", async () => {
    const able = (await openStudio(await both).get("/app/studio/image")).main
    expect([...able.matchAll(/name="model" value="([^"]+)"[^>]*data-avoids/g)].map((m) => m[1])).toEqual([EDITOR])
    expectText(able, [`name="negative_prompt" maxlength="16384" autocomplete="off" disabled`])
    const editors = [...able.matchAll(/name="model" value="([^"]+)"[^>]*data-edits/g)].map((m) => m[1])
    expect(editors).toEqual([EDITOR])
    const unable = openStudio(await computer({ installed: [PLAIN], selected: { image: [PLAIN] } }))
    expectText((await unable.get("/app/studio/image")).main, [`id="image-needs-edit"`], ["data-edits"])
  })
})

describe("a transcript", () => {
  const SEND = "/app/lab/transcribe"
  const form = { model: "whisper-base-q8_0", language: "es" }

  test("that failed is tried again with the same recording and settings, while that is kept", async () => {
    const studio = openStudio()
    await studio.upload(SEND, form, { file: ["talk.wav", "RIFFtalk"] })
    const first = studio.api.last
    studio.runs.get("run_1")!.status = "failed"
    const again = `${SEND}/run_1/again`
    expectText((await studio.get("/app/lab/runs/run_1")).body, [`hx-post="${again}"`, "Try again"])
    studio.api.clear()
    expect((await studio.post(again)).headers.get("HX-Retarget")).toBe("#lab-items")
    const fields = ({ contentType, body }: APICall) => {
      const read = readMultipart(contentType, body)
      return "form" in read ? [...read.form] : undefined
    }
    expect(fields(studio.api.changes[0]!)).toEqual(fields(first))
    studio.api.clear()
    results(studio.ui).drop(notesOf(studio.ui).items.get("run_1")!.data.source)
    expectText((await studio.get("/app/lab/runs/run_1")).body, [], ["Try again"])
    expectText((await studio.post(again)).body, ["no longer here"])
    expect(studio.api.changes).toEqual([])
  })

  const heard = [
    { start: 0, end: 1.5, text: " Anna Kovac called." },
    { start: 1.5, end: 3, text: " She'll be late." }
  ]
  const text = " Anna Kovac called. She'll be late."
  const openTranscript = async (result: object, options: AppOptions = {}) => {
    const studio = openStudio({
      ...options,
      api: {
        [`GET ${RUNS}/run_1/result`]: result,
        ...options.api
      }
    })
    await studio.upload(SEND, { ...form, prompt: "Ana  Kovač,\nRijeka" }, { file: ["talk.wav", "RIFFtalk"] })
    studio.runs.get("run_1")!.status = "completed"
    await studio.get("/app/lab/runs/run_1")
    const save = (lines: ReadonlyArray<string>) => {
      const body = new FormData()
      for (const line of lines) body.append("line", line)
      return studio.sendForm(`${SEND}/run_1/edit`, body)
    }
    const files = async () =>
      Promise.all(
        ["txt", "srt", "vtt"].map(
          async (format) => (await studio.get(`/app/lab/runs/run_1/export?format=${format}`)).body
        )
      )
    return { studio, save, files }
  }

  test("is named after its file as it was, with the quotes a browser writes as %22", async () => {
    const studio = openStudio({ api: { [`GET ${RUNS}/run_1/result`]: { text, segments: heard } } })
    await studio.upload(SEND, form, { file: ["My %22best%22 100% take%20.wav", "RIFF"] })
    expect(studio.api.last.text).toContain('filename="My \\"best\\" 100% take%20.wav"')
    studio.runs.get("run_1")!.status = "completed"
    expectText((await studio.get("/app/lab/runs/run_1")).body, ["My &#34;best&#34; 100% take%20.wav"])
    const file = await studio.get("/app/lab/runs/run_1/export?format=txt")
    expect(file.headers.get("content-disposition")).toContain('filename="My best 100_ take_20.txt"')
  })

  test("is told which words to expect", async () => {
    const { studio } = await openTranscript({ text, segments: heard })
    expect(studio.api.changes[0]!.text).toContain(`name="prompt"\r\n\r\nAna Kovač, Rijeka\r\n`)
  })

  test("is corrected line by line, and every export has the corrections", async () => {
    const { studio, save, files } = await openTranscript({ text, segments: heard })
    const fields = (await studio.get(`${SEND}/run_1/edit`)).body
    expect([...fields.matchAll(/name="line"[^>]*>([^<]*)</g)].map((m) => m[1])).toEqual([
      "Anna Kovac called.",
      "She&#39;ll be late."
    ])
    const saved = await save(["Ana Kovač\r\ncalled <twice>.", "She'll be late."])
    expectText(saved.body, ["Ana Kovač called &lt;twice&gt;."], ["Anna Kovac", 'name="line"'])
    expect(await files()).toEqual([
      "Ana Kovač called <twice>. She'll be late.\n",
      expect.stringContaining("00:00:00,000 --> 00:00:01,500\nAna Kovač called <twice>.\n"),
      expect.stringContaining("00:00:01.500 --> 00:00:03.000\nShe'll be late.\n")
    ])
    await save(["", "She'll be late."])
    expect((await files())[1]).toBe("1\n00:00:01,500 --> 00:00:03,000\nShe'll be late.\n\n")
  })

  test("that has no times is corrected as one text", async () => {
    const { save, files } = await openTranscript({ text })
    await save(["Ana called.\r\nShe'll be late."])
    expect((await files())[0]).toBe("Ana called.\nShe'll be late.\n")
  })

  test("that is removed takes its recording along, unless another made from it is left", async () => {
    const { studio } = await openTranscript({ text })
    const { source } = notesOf(studio.ui).items.get("run_1")!.data
    await studio.post(`${SEND}/run_1/again`)
    const recording = async () => (await studio.get(`/app/lab/results/${source}`)).status
    await studio.post("/app/lab/runs/run_1/remove")
    expect(await recording()).toBe(200)
    await studio.post("/app/lab/runs/run_2/remove")
    expect(await recording()).toBe(404)
  })

  test("that can't be read for a moment isn't said to be gone", async () => {
    const { studio, save } = await openTranscript({ text })
    studio.api.replies[`GET ${RUNS}/run_1`] = [503, {}]
    for (const answer of [await save(["Ana called."]), await studio.get(`${SEND}/run_1/edit`)])
      expectText(answer.body, ["couldn’t be loaded"], ["no longer here"])
  })

  test("without words says so, has nothing to correct or export, and can be tried again", async () => {
    const { studio, save, files } = await openTranscript({ text: "", segments: [] })
    const says = ["No speech was heard in this file.", "Try again"]
    expectText((await studio.get("/app/lab/runs/run_1")).body, says, ["Correct the words", "Export", "alert"])
    expectText((await studio.get(`${SEND}/run_1/edit`)).body, says, ['name="line"'])
    expect((await save(["Hello"])).headers.get("HX-Retarget")).toBe("#lab-result")
    expect(await files()).not.toContainEqual(expect.stringContaining("Hello"))
    expect((await studio.get("/app/lab/runs/run_1/export?format=txt")).status).toBe(404)

    studio.api.clear()
    expect((await studio.post(`${SEND}/run_1/again`)).headers.get("HX-Retarget")).toBe("#lab-items")
    expect(studio.api.changes[0]!.text).toContain(`name="prompt"\r\n\r\nAna Kovač, Rijeka\r\n`)
  })

  test("keeps what was typed when it can't be saved", async () => {
    const { studio, save, files } = await openTranscript({ text, segments: heard })
    const before = await files()
    const refused = async (lines: ReadonlyArray<string>, says: string) => {
      const answer = await save(lines)
      expect(answer.headers.get("HX-Retarget")).toBe("#lab-result")
      expectText(answer.body, [says])
    }
    await refused(["one"], "changed in another tab")
    await refused([" ", ""], "at least one line")
    expect(await files()).toEqual(before)
    studio.runs.delete("run_1")
    await refused(["Ana called.", "She'll be late."], "no longer here")
  })

  test("of as many lines as the longest recording has is corrected, and a longer one says why not", async () => {
    const of = (n: number) => {
      const segments = Array.from({ length: n }, (_, i) => ({ start: i, end: i + 1, text: ` w${i}` }))
      return { text: segments.map((s) => s.text).join(""), segments }
    }
    const long = await openTranscript(of(TRANSCRIPT_LINES))
    const lines = Array.from({ length: TRANSCRIPT_LINES }, (_, i) => (i === 1500 ? "corrected" : `w${i}`))
    await long.save(lines)
    expect((await long.files())[0]).toContain("w1499 corrected w1501")
    const tooLong = await openTranscript(of(TRANSCRIPT_LINES + 1))
    expectText((await tooLong.studio.get(`${SEND}/run_1/edit`)).body, ["more than 10,000 lines"], ['name="line"'])
    expectText((await tooLong.save([...lines, "x"])).body, ["too long or could not be read"], ["another tab"])
  })

  test("in Cantonese is asked for only from a model that knows it", async () => {
    const studio = openStudio()
    const send = (model: string) => studio.upload(SEND, { model, language: "yue" }, { file: ["a.wav", "RIFF"] })
    expectText((await send("whisper-base-q8_0")).body, ["doesn’t know Cantonese"])
    expect(studio.api.changes).toEqual([])
    await send("whisper-large-v3-turbo")
    expect(studio.api.last.text).toContain(`name="language"\r\n\r\nyue\r\n`)
  })

  test("is translated only by a model that can", async () => {
    const [SMALL, TURBO] = ["whisper-base-q8_0", "whisper-large-v3-turbo"]
    const deps = await computer({ installed: [SMALL, TURBO], selected: { stt: [SMALL, TURBO] } })
    // What whisper.cpp files start with: the vocabulary, and how many layers hear and how many write.
    const header = (vocab: number, audio: number, text: number) => {
      const b = Buffer.alloc(48)
      ;[0x67676d6c, vocab, 1500, 512, 8, audio, 448, 512, 8, text, 80, 1].forEach((n, i) => b.writeInt32LE(n, i * 4))
      return b
    }
    for (const [id, start] of [
      [SMALL, header(51865, 6, 6)],
      [TURBO, header(51866, 32, 4)]
    ] as const) {
      const file = openSync(join(deps.rootDir, "models/stt", deps.catalog.byId(id)!.artifacts[0]!.filename), "r+")
      writeSync(file, start, 0, start.length, 0)
      closeSync(file)
    }
    const studio = openStudio(deps)
    const page = (await studio.get("/app/studio/transcribe")).main
    expect([...page.matchAll(/value="([^"]+)"[^>]*data-translates/g)].map((m) => m[1])).toEqual([SMALL])
    const send = (model: string) => studio.upload(SEND, { model, translate: "on" }, { file: ["a.wav", "RIFF"] })
    expectText((await send(TURBO)).body, ["can’t translate"])
    expect(studio.api.changes).toEqual([])
    await send(SMALL)
    expect(studio.api.last.path).toBe(`${RUNS}/v1/audio/translations`)
  })
})

describe("a recorded voice", () => {
  const [OWN, CLONES] = ["kokoro-82m-v1.0-q8", "qwen3-tts-1.7b-base-q4_k_m"] as const
  const page = async (installed: ReadonlyArray<string>, asked = "voice-1") => {
    const voice: Voice = { ...({} as Voice), id: "voice-1", name: "Mine" }
    const deps = await computer({ installed, selected: { tts: [...installed] } })
    const studio = openStudio({ ...deps, voices: () => Effect.succeed([voice]) })
    return (await studio.get("/app/studio/speech?voice=" + asked)).main
  }
  const chosen = (main: string, name: string) =>
    [...main.matchAll(new RegExp(`name="${name}" value="([^"]+)"[^>]*checked`, "g"))].map((m) => m[1])

  test("opens in Speech already chosen, with a model that can speak in it", async () => {
    const main = await page([OWN, CLONES])
    expect([chosen(main, "model"), chosen(main, "voice")]).toEqual([[CLONES], ["voice-1"]])
    expectText(main, [], ["no longer here"])
    expectText(await page([OWN]), ["can use your own voices"], ["no longer here"])
  })

  test("that was deleted says so in Speech", async () => {
    expectText(await page([OWN, CLONES], "voice-2"), ["That voice is no longer here"])
  })
})

describe("a video", () => {
  const MODEL = "fastwan2.2-ti2v-5b-q6_k"
  const ID = "6f1c2c3e-8a7b-4c1d-9e2f-0123456789ab"
  const VIDEOS = "/v1/videos"
  const page = `/app/lab/video/${ID}`

  const openVideos = async () => {
    const job = { id: ID, status: "queued", created_at: Math.trunc(Date.now() / 1000) } as Record<string, unknown>
    const app = openApp({
      ...(await computer({ installed: [MODEL], selected: { video: [MODEL] } })),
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
    expectText((await app.get("/app/studio/video")).main, ["Making the video", `value="${MODEL}"`])
    expect((await app.get("/app/lab/active")).body).toContain(`"video":1`)
    Object.assign(job, { status: "completed", content_type: "video/mp4", bytes: 10 })
    expectText((await app.get(page)).body, [`src="${page}/content`], ["every 2s"])
  })

  test("that failed says why, and tries again with the same words and picture", async () => {
    const { app, job, sent } = await openVideos()
    const asked = app.api.sent[0]!
    Object.assign(job, { status: "failed", error: { code: "insufficient_memory", message: "x" } })
    expectText((await app.get(page)).body, ["isn’t enough free memory", "Try again", "/app/models/running"])
    app.api.clear()
    await app.post(`${page}/again`)
    expect(app.api.sent).toMatchObject([sent])
    expect(app.api.sent[0]!.seed).toBe(asked.seed)
    app.api.replies[`POST ${VIDEOS}`] = [429, { error: { code: "video_job_busy", message: "x" } }]
    expectText((await app.post(`${page}/again`)).body, ["One video at a time"])
  })

  test("opens with a kept picture to animate, for someone who may", async () => {
    const deps = await computer({ installed: [MODEL], selected: { video: [MODEL] } })
    const studio = openStudio(deps)
    await studio.post(GENERATE, { prompt: "a boat" })
    studio.runs.get("run_1")!.status = "completed"
    const item = (await studio.get("/app/lab/runs/run_1")).body
    const link = /href="(\/app\/studio\/video\?picture=([0-9a-f]{32}))"/.exec(item)
    expectText((await studio.get(link![1]!)).main, [`data-start-from="/app/lab/results/${link![2]}"`])
    const gone = (await studio.get("/app/studio/video?picture=nope")).main
    expectText(gone, ["no longer here"], ["data-start-from"])
    results(studio.ui).drop(link![2]!)
    studio.api.replies[`GET ${RUNS}/run_1/result`] = [503, {}]
    const later = (await studio.get(link![1]!)).main
    expectText(later, ["That picture couldn’t be loaded. Reload to try again."], ["no longer here", "data-start-from"])
    delete studio.api.replies[`GET ${RUNS}/run_1/result`]
    expectText((await studio.get(link![1]!)).main, [`data-start-from="/app/lab/results/${link![2]}"`])
    const without = openStudio({ ...deps, as: ["models:read", "inference:image"] })
    without.add({ status: "completed" })
    expectText((await without.get("/app/lab/runs/run_1")).body, ["data-result-img"], ["Animate"])
  })

  test("made again is another take, unless a seed is asked for", async () => {
    const { app, job } = await openVideos()
    Object.assign(job, { status: "completed", content_type: "video/mp4", bytes: 10 })
    expectText((await app.get(page)).body, [`hx-vals='{"mode":"new"}'`])
    await app.post(`${page}/again`, { mode: "new" })
    const send = (seed: string) => app.upload("/app/lab/video", { model: MODEL, prompt: "a boat", seed }, {})
    await send("7")
    const seeds = app.api.sent.map((s) => s.seed)
    expect(seeds).toEqual([expect.any(Number), expect.any(Number), 7])
    expect(seeds[0]).not.toBe(seeds[1])
    await send("0")
    expectText((await app.get(page)).body, [" · Seed 0"])
    app.api.clear()
    expectText((await send("-1")).body, ["whole number up to"])
    expect(app.api.changes).toEqual([])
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
    expect(store.each.get("a")?.bytes).toBeLessThanOrEqual(RESULT_BYTES_EACH)
    put(store, "c", 120)
    expect(store.bytes).toBeLessThanOrEqual(RESULT_BYTES)
    for (let i = 0; i < RESULT_LIMIT + 5; i++) store.put("a", "image/png", bytes("x"))
    expect(store.each.get("a")?.count).toBe(RESULT_LIMIT)
  })

  test("is not pushed out by someone who keeps more", () => {
    const store = new ResultStore()
    const small = put(store, "b", 1)
    for (let i = 0; i < RESULT_LIMIT * 2; i++) store.put("a", "image/png", bytes("x"))
    for (const owner of ["a", "c", "d", "a", "c", "d"]) for (let i = 0; i < 4; i++) put(store, owner, 30)
    expect(store.get("b", small)).toBeDefined()
    expect(store.bytes).toBeLessThanOrEqual(RESULT_BYTES)
    const held = [...store.items.values()].reduce((sum, it) => sum + it.body.length, 0)
    expect([held, store.order.length]).toEqual([store.bytes, store.items.size])
  })

  test("is fetched again rather than kept in place of what can't be, whoever has it", () => {
    const store = new ResultStore()
    const again = () => true
    const mine = put(store, "a", 120)
    const theirs = put(store, "b", 100)
    const other = store.put("c", "image/png", new Uint8Array(40 * MIB), again)
    expect([mine, theirs].map((id, i) => store.get("ab"[i]!, id) !== undefined)).toEqual([true, true])
    expect([store.get("c", other), store.bytes]).toEqual([undefined, 220 * MIB])
    const kept = store.put("a", "image/png", bytes("x"), again)
    const speech = put(store, "a", 8)
    expect([kept, mine, speech].map((id) => store.get("a", id) !== undefined)).toEqual([false, true, true])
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

  test("keeps the notes of someone with few when another has many", () => {
    const notes = new LabNotes()
    notes.put("b", "mine", "words")
    for (let i = 0; i <= NOTE_LIMIT; i++) notes.put("a", `run${i}`, "words")
    expect([notes.get("b", "mine")?.prompt, notes.get("a", "run0")]).toEqual(["words", undefined])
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
