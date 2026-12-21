// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * remote_media_test.go: a chat content part carries its content. The gateway refuses one that names
 * an address instead, with one code, before anything reaches a backend, through an API key and
 * through a signed-in page alike.
 */
import { beforeAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { type BrowserAccess, registration } from "../../../src/auth/access.ts"
import { Browser, SESSION_COOKIE } from "../../../src/auth/browser.ts"
import { createSession } from "../../../src/auth/users.ts"
import { CHAT_MODEL, type Gateway, newGateway, raw } from "../gatewaytest.ts"

const ORIGIN = "https://lb.example.test"
const HOST = "lb.example.test"
const IMAGE_TEXT = "This gateway does not fetch images from web addresses; send the image itself as a data: URL."
const AUDIO_TEXT = "This gateway does not fetch audio from web addresses; send the audio itself as base64."
const FILE_TEXT = "This gateway does not fetch files from web addresses; send the file itself as a data: URL."
const ONE_PIXEL_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

interface Route {
  readonly name: string
  readonly path: string
  readonly host: string
  readonly headers: Record<string, string>
}

interface Refusal {
  readonly status: number
  readonly code: unknown
  readonly param: unknown
  readonly message: unknown
  readonly raw: string
}

let g: Gateway
let routes: Array<Route>

/** newMediaGateway: an API key and a signed-in browser, each holding only inference:chat. */
beforeAll(async () => {
  const issuer = "https://accounts.example.test"
  const access: BrowserAccess = {
    origin: ORIGIN,
    permissions: ["inference:chat"],
    provider: {
      kind: "direct",
      teamDomain: "",
      audience: "",
      registrations: [
        registration({
          kind: "oidc",
          id: "google",
          name: "Google",
          issuer,
          clientId: "cid",
          clientAuthentication: { kind: "none", clientSecret: "" }
        })
      ]
    }
  }
  g = await newGateway({
    fake: true,
    configure: async ({ root, store }) => ({ browser: new Browser(store, root.dir, access) })
  })
  const key = await g.key("inference:chat")
  const token = await Effect.runPromise(
    createSession(g.store, "browser:person", { issuer, subject: "person", verifiedEmail: "person@example.test" })
  )
  routes = [
    { name: "api key", path: "/v1/chat/completions", host: "", headers: { Authorization: "Bearer " + key } },
    {
      name: "signed-in page",
      path: "/app/api/v1/chat/completions",
      host: HOST,
      headers: {
        Cookie: `${SESSION_COOKIE}=${token}`,
        Origin: ORIGIN,
        "X-Localbase-Ui": "1",
        "Sec-Fetch-Site": "same-origin"
      }
    }
  ]
})

const send = async (route: Route, body: string): Promise<Refusal> => {
  const r = await raw(
    g.listening.port,
    "POST",
    route.path,
    { "Content-Type": "application/json", ...route.headers },
    body,
    route.host === "" ? undefined : route.host
  )
  let e: Record<string, unknown> = {}
  try {
    e = ((JSON.parse(r.body) as { error?: Record<string, unknown> }).error ?? {}) as Record<string, unknown>
  } catch {
    // the status says it
  }
  return { status: r.status, code: e["code"], param: e["param"], message: e["message"], raw: r.body }
}

const noBackend = () => expect(g.llm.running().modelId).toBe("")

const userParts = (...parts: Array<string>) =>
  `{"model":"${CHAT_MODEL}","messages":[{"role":"user","content":[${parts.join(",")}]}]}`
const TEXT_PART = `{"type":"text","text":"look"}`
const imagePart = (url: string) => `{"type":"image_url","image_url":{"url":${JSON.stringify(url)}}}`

describe("content from an address is refused before a backend", () => {
  const cases: Array<readonly [string, string, string, string]> = []
  const imageParam = "messages.0.content.1.image_url.url"
  for (const url of [
    "https://example.test/a.png",
    "http://example.test/a.png",
    "HTTP://EXAMPLE.TEST/A.PNG",
    "http://127.0.0.1:9/a.png",
    "http://[::1]:9/a.png",
    "file:///tmp/a.png",
    "/tmp/a.png",
    "ftp://example.test/a.png",
    "//example.test/a.png",
    "example.test/a.png",
    "blob:https://example.test/a",
    " data:image/png;base64,QUJD",
    "dat"
  ]) {
    cases.push(["image " + url, imagePart(url), imageParam, IMAGE_TEXT])
  }
  for (const v of [
    "https://example.test/a.wav",
    "http://127.0.0.1:9/a.wav",
    "http://localhost/a",
    "file:///tmp/a.wav",
    "file:/tmp/a",
    "//example.test/a.wav",
    "example.test:80/a"
  ]) {
    cases.push([
      "audio " + v,
      `{"type":"input_audio","input_audio":{"format":"wav","data":${JSON.stringify(v)}}}`,
      "messages.0.content.1.input_audio.data",
      AUDIO_TEXT
    ])
  }
  for (const v of [
    "https://example.test/a.pdf",
    "http://127.0.0.1:9/a.pdf",
    "http://localhost/a",
    "file:///tmp/a.pdf",
    "//example.test/a.pdf"
  ]) {
    cases.push([
      "file data " + v,
      `{"type":"file","file":{"filename":"a.pdf","file_data":${JSON.stringify(v)}}}`,
      "messages.0.content.1.file.file_data",
      FILE_TEXT
    ])
    cases.push([
      "file id " + v,
      `{"type":"file","file":{"file_id":${JSON.stringify(v)}}}`,
      "messages.0.content.1.file.file_id",
      FILE_TEXT
    ])
  }
  test("every route, every case", async () => {
    const problems: Array<string> = []
    for (const route of routes) {
      for (const [name, part, param, message] of cases) {
        const got = await send(route, userParts(TEXT_PART, part))
        if (
          got.status !== 400 ||
          got.code !== "remote_media_not_allowed" ||
          got.param !== param ||
          got.message !== message
        ) {
          problems.push(`${route.name}/${name}: ${got.status} ${got.raw}`)
        }
      }
    }
    expect(problems).toEqual([])
    noBackend()
  })
})

test("the refusal names the first address and wins over other problems", async () => {
  const url = imagePart("https://example.test/a.png")
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    [
      "a later message",
      `{"model":"${CHAT_MODEL}","messages":[{"role":"user","content":"hi"},{"role":"assistant","content":"yes"},{"role":"user","content":[${url}]}]}`,
      "messages.2.content.0.image_url.url"
    ],
    ["after a good image", userParts(imagePart(ONE_PIXEL_PNG), url), "messages.0.content.1.image_url.url"],
    ["two addresses", userParts(url, imagePart("https://example.test/b.png")), "messages.0.content.0.image_url.url"],
    [
      "another field is wrong",
      `{"model":"${CHAT_MODEL}","temperature":9,"messages":[{"role":"user","content":[${url}]}]}`,
      "messages.0.content.0.image_url.url"
    ],
    ["no model", `{"messages":[{"role":"user","content":[${url}]}]}`, "messages.0.content.0.image_url.url"],
    [
      "a model this gateway lacks",
      `{"model":"no-such-model","messages":[{"role":"user","content":[${url}]}]}`,
      "messages.0.content.0.image_url.url"
    ],
    [
      "streaming",
      `{"model":"${CHAT_MODEL}","stream":true,"messages":[{"role":"user","content":[${url}]}]}`,
      "messages.0.content.0.image_url.url"
    ],
    [
      "a bad detail",
      userParts(`{"type":"image_url","image_url":{"detail":"x","url":"https://example.test/a.png"}}`),
      "messages.0.content.0.image_url.url"
    ],
    [
      "audio in a bad format",
      userParts(`{"type":"input_audio","input_audio":{"format":"ogg","data":"https://example.test/a"}}`),
      "messages.0.content.0.input_audio.data"
    ],
    [
      "a file with an extra field",
      userParts(`{"type":"file","file":{"filename":"a","file_id":"b","file_data":"https://example.test/a"}}`),
      "messages.0.content.0.file.file_data"
    ],
    [
      "with a detail",
      userParts(`{"type":"image_url","image_url":{"detail":"low","url":"https://example.test/a.png"}}`),
      "messages.0.content.0.image_url.url"
    ]
  ]
  const problems: Array<string> = []
  for (const [name, body, param] of cases) {
    const got = await send(routes[0]!, body)
    if (got.status !== 400 || got.code !== "remote_media_not_allowed" || got.param !== param) {
      problems.push(`${name}: ${got.status} ${got.raw}`)
    }
  }
  expect(problems).toEqual([])
  noBackend()
})

// Parts the gateway has never accepted stay refused as they were, whatever they name, and other
// roles still take only text.
test("parts that were never accepted stay refused", async () => {
  const u = `"https://example.test/a"`
  const bodies = new Map<string, string>()
  for (const p of [
    `{"type":"video_url","video_url":{"url":${u}}}`,
    `{"type":"audio_url","audio_url":{"url":${u}}}`,
    `{"type":"input_image","image_url":${u}}`,
    `{"type":"input_file","file_url":${u}}`,
    `{"type":"image_url","image_url":${u}}`,
    `{"type":"image_url","image_url":{}}`,
    `{"type":"IMAGE_URL","image_url":{"url":${u}}}`
  ]) {
    bodies.set("user " + p, userParts(p))
  }
  for (const role of ["system", "developer", "assistant"]) {
    bodies.set(
      role + " image",
      `{"model":"${CHAT_MODEL}","messages":[{"role":"${role}","content":[{"type":"image_url","image_url":{"url":${u}}}]}]}`
    )
  }
  bodies.set(
    "tool image",
    `{"model":"${CHAT_MODEL}","messages":[{"role":"tool","tool_call_id":"c","content":[{"type":"image_url","image_url":{"url":${u}}}]}]}`
  )
  const problems: Array<string> = []
  for (const route of routes) {
    for (const [name, body] of bodies) {
      const got = await send(route, body)
      if (got.status !== 400 || got.code !== "validation_failed") problems.push(`${route.name}/${name}: ${got.raw}`)
    }
  }
  expect(problems).toEqual([])
  noBackend()
})

// A detached run takes the same route, so its request gets the same refusal and no run is left behind.
test("a detached run is refused the same way", async () => {
  const r = await send(
    { ...routes[0]!, path: "/_localbase/runs/v1/chat/completions" },
    userParts(imagePart("https://example.test/a.png"))
  )
  expect([r.status, r.code]).toEqual([400, "remote_media_not_allowed"])
  const list = await raw(g.listening.port, "GET", "/_localbase/runs", routes[0]!.headers)
  expect((JSON.parse(list.body) as { data?: Array<unknown> }).data).toEqual([])
  noBackend()
})

// Run last: it starts the backend.
test("content sent directly still works", async () => {
  const cases: Record<string, string> = {
    text: `{"model":"${CHAT_MODEL}","messages":[{"role":"user","content":"hello"}]}`,
    "text parts": userParts(TEXT_PART),
    "an image": userParts(TEXT_PART, imagePart(ONE_PIXEL_PNG)),
    "an image only": userParts(imagePart(ONE_PIXEL_PNG)),
    "an image, detail": userParts(
      `{"type":"image_url","image_url":{"detail":"high","url":${JSON.stringify(ONE_PIXEL_PNG)}}}`
    ),
    "a scheme in caps": userParts(imagePart("DATA:image/png;base64,QUJD")),
    "audio as base64": userParts(
      `{"type":"input_audio","input_audio":{"format":"mp3","data":"//uQxAAAAAAAAAAAAAAA+/=="}}`
    ),
    "audio, urlsafe": userParts(`{"type":"input_audio","input_audio":{"format":"wav","data":"UklG-Rg_"}}`),
    "audio, wrapped": userParts(`{"type":"input_audio","input_audio":{"format":"wav","data":"UklG\\r\\nRg=="}}`),
    "audio, spaces": userParts(`{"type":"input_audio","input_audio":{"format":"wav","data":"UklG Rg== "}}`),
    "audio, tabs": userParts(`{"type":"input_audio","input_audio":{"format":"wav","data":"UklG\\tRg=="}}`),
    "audio, plus": userParts(`{"type":"input_audio","input_audio":{"format":"wav","data":"Ukl+"}}`),
    "audio as data": userParts(
      `{"type":"input_audio","input_audio":{"format":"wav","data":"data:audio/wav;base64,UklG"}}`
    ),
    "a file as data": userParts(
      `{"type":"file","file":{"filename":"a.pdf","file_data":"data:application/pdf;base64,QUJD"}}`
    ),
    "a file as base64": userParts(`{"type":"file","file":{"filename":"a.pdf","file_data":"QUJD"}}`),
    "a file by id": userParts(`{"type":"file","file":{"file_id":"file-abc_123"}}`),
    "a name with a dot": userParts(
      `{"type":"file","file":{"filename":"https://example.test/a.pdf","file_data":"QUJD"}}`
    )
  }
  const problems: Array<string> = []
  for (const route of routes) {
    for (const [name, body] of Object.entries(cases)) {
      const got = await send(route, body)
      if (got.status !== 200 || !got.raw.includes("hello from")) problems.push(`${route.name}/${name}: ${got.raw}`)
    }
  }
  expect(problems).toEqual([])
  expect(g.llm.running().modelId).toBe(CHAT_MODEL)
}, 60_000)
