// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A chat content part carries its content: one that names an address to fetch is refused before a backend. */
import { beforeAll, expect, test } from "bun:test"
import { type Answer, CHAT_MODEL, type Gateway, newGateway, SIGN_IN_HOST } from "../gatewaytest.ts"

const REFUSED = "remote_media_not_allowed"
const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
const RUN = "/_localbase/runs/v1/chat/completions"

let g: Gateway
let routes: Record<string, (body: object) => Promise<Answer>>

beforeAll(async () => {
  g = await newGateway({ fake: true, signIn: ["inference:chat"] })
  const token = await g.key("inference:chat")
  const headers = { ...(await g.session("person")), Host: SIGN_IN_HOST }
  routes = {
    "an API key": (body) => g.post("/v1/chat/completions", body, token),
    "a signed-in page": (body) => g.send("POST", "/app/api/v1/chat/completions", { body, headers }),
    "a detached run": (body) => g.post(RUN, body, token)
  }
})

const text = { type: "text", text: "look" }
const image = (url: string, extra = {}) => ({ type: "image_url", image_url: { url, ...extra } })
const audio = (data: string, format = "wav") => ({ type: "input_audio", input_audio: { format, data } })
const file = (extra: object) => ({ type: "file", file: extra })
const user = (...content: Array<object>) => ({ role: "user", content })
const chat = (messages: Array<object>, extra = {}) => ({ model: CHAT_MODEL, messages, ...extra })
const ADDRESS = "https://example.test/a"

const says = {
  image: "This gateway does not fetch images from web addresses; send the image itself as a data: URL.",
  audio: "This gateway does not fetch audio from web addresses; send the audio itself as base64.",
  file: "This gateway does not fetch files from web addresses; send the file itself as a data: URL."
}
const ADDRESSES = [
  "https://example.test/a",
  "http://127.0.0.1:9/a",
  "http://localhost/a",
  "file:///tmp/a",
  "//example.test/a"
]

test("content from an address is refused by every way in, naming the part", async () => {
  const cases: ReadonlyArray<readonly [part: object, field: string, message: string]> = [
    ...[
      ...ADDRESSES,
      "HTTP://EXAMPLE.TEST/A.PNG",
      "http://[::1]:9/a.png",
      "/tmp/a.png",
      "ftp://example.test/a.png",
      "example.test/a.png",
      "blob:https://example.test/a",
      " data:image/png;base64,QUJD",
      "dat"
    ].map((url) => [image(url), "image_url.url", says.image] as const),
    ...[...ADDRESSES, "file:/tmp/a", "example.test:80/a"].map(
      (data) => [audio(data), "input_audio.data", says.audio] as const
    ),
    ...ADDRESSES.flatMap((url) => [
      [file({ filename: "a.pdf", file_data: url }), "file.file_data", says.file] as const,
      [file({ file_id: url }), "file.file_id", says.file] as const
    ])
  ]
  const problems: Array<string> = []
  for (const [way, send] of Object.entries(routes)) {
    for (const [part, field, message] of cases) {
      const { status, error } = await send(chat([user(text, part)]))
      const got = [status, error.code, error.param, error.message].join(" ")
      const want = [400, REFUSED, `messages.0.content.1.${field}`, message].join(" ")
      if (got !== want) problems.push(`${way} ${JSON.stringify(part)}: ${got}`)
    }
  }
  expect(problems).toEqual([])
  const runs = await g.send("GET", "/_localbase/runs", { token: await g.key() })
  expect(runs.json.data).toEqual([])
  expect(g.llm.running().modelId).toBe("")
})

test("the refusal names the first address, and comes before any other problem", async () => {
  const messages = [user(image(ADDRESS))]
  const first = "messages.0.content.0.image_url.url"
  for (const [body, param] of [
    [chat([user(text), { role: "assistant", content: "yes" }, user(image(ADDRESS))]), first.replace("0", "2")],
    [chat([user(image(PNG), image(ADDRESS))]), first.replace("content.0", "content.1")],
    [chat([user(image(ADDRESS), image(ADDRESS))]), first],
    [chat(messages, { temperature: 9 }), first],
    [chat(messages, { model: undefined }), first],
    [chat(messages, { model: "no-such-model" }), first],
    [chat(messages, { stream: true }), first],
    [chat([user(image(ADDRESS, { detail: "x" }))]), first],
    [chat([user(audio(ADDRESS, "ogg"))]), "messages.0.content.0.input_audio.data"],
    [chat([user(file({ filename: "a", file_id: "b", file_data: ADDRESS }))]), "messages.0.content.0.file.file_data"]
  ] as const) {
    const { status, error } = await routes["an API key"]!(body)
    expect([body, status, error.code, error.param]).toEqual([body, 400, REFUSED, param])
  }
})

test("a part that was never accepted stays refused, and other roles take only text", async () => {
  const part = { type: "image_url", image_url: { url: ADDRESS } }
  for (const message of [
    user({ type: "video_url", video_url: { url: ADDRESS } }),
    user({ type: "audio_url", audio_url: { url: ADDRESS } }),
    user({ type: "input_image", image_url: ADDRESS }),
    user({ type: "input_file", file_url: ADDRESS }),
    user({ type: "image_url", image_url: ADDRESS }),
    user({ type: "image_url", image_url: {} }),
    user({ type: "IMAGE_URL", image_url: { url: ADDRESS } }),
    { role: "system", content: [part] },
    { role: "developer", content: [part] },
    { role: "assistant", content: [part] },
    { role: "tool", tool_call_id: "c", content: [part] }
  ]) {
    const { status, error } = await routes["an API key"]!(chat([message]))
    expect([message, status, error.code]).toEqual([message, 400, "validation_failed"])
  }
  expect(g.llm.running().modelId).toBe("")
})

test("content sent directly still reaches the model", async () => {
  for (const part of [
    text,
    image(PNG),
    image(PNG, { detail: "high" }),
    image("DATA:image/png;base64,QUJD"),
    audio("//uQxAAAAAAAAAAAAAAA+/==", "mp3"),
    audio("UklG-Rg_"),
    audio("UklG\r\nRg=="),
    audio("UklG\tRg== "),
    audio("data:audio/wav;base64,UklG"),
    file({ filename: "a.pdf", file_data: "data:application/pdf;base64,QUJD" }),
    file({ filename: "a.pdf", file_data: "QUJD" }),
    file({ file_id: "file-abc_123" }),
    file({ filename: "https://example.test/a.pdf", file_data: "QUJD" })
  ]) {
    const r = await routes["an API key"]!(chat([user(part)]))
    expect([part, r.status, r.body.includes("hello from")]).toEqual([part, 200, true])
  }
}, 30_000)
