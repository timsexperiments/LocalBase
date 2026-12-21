// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * gateway_test.go: the inference routes through a whole no-auth gateway over the Go fake backend:
 * request validation, model kinds, structured output, response normalization, context overflow, the
 * tool gate, embeddings and systemone.
 */
import { beforeAll, describe, expect, test } from "bun:test"
import { CHAT_MODEL, DECISION_MODEL, EMBEDDING_MODEL, type Gateway, newGateway } from "../gatewaytest.ts"

let g: Gateway

beforeAll(async () => {
  g = await newGateway({ fake: true, noAuth: true })
})

interface Result {
  readonly status: number
  readonly headers: Headers
  readonly body: string
  readonly code: string
}

const post = async (path: string, body: string): Promise<Result> => {
  const res = await g.fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body })
  const text = await res.text()
  let code = ""
  try {
    code = String((JSON.parse(text) as { error?: { code?: unknown } }).error?.code ?? "")
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, body: text, code }
}

const chat = (content: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ model: CHAT_MODEL, ...extra, messages: [{ role: "user", content }] })

describe("chat validation", () => {
  test.each([
    [`{"messages":[]}`, "validation_failed"],
    [`{"model":" ","messages":[]}`, "validation_failed"],
    [`{"model":"m","messages":[{"role":"robot","content":"x"}]}`, "validation_failed"],
    [`{"model":"m","messages":[{"role":"assistant"}]}`, "validation_failed"],
    [`{"model":"m","messages":[],"temperature":3}`, "validation_failed"],
    [`{"model":"m","messages":[],"tool_choice":{"type":"function","function":{"name":"x"}}}`, "validation_failed"],
    [
      `{"model":"m","messages":[],"response_format":{"type":"json_schema","json_schema":{"name":"bad name","schema":{}}}}`,
      "validation_failed"
    ],
    [`not json`, "validation_failed"],
    [`{"model":"nope","messages":[{"role":"user","content":"x"}]}`, "model_not_found"]
  ])("%s", async (body, code) => {
    expect((await post("/v1/chat/completions", body)).code).toBe(code)
  })

  test("response_format names its param", async () => {
    const got = await post(
      "/v1/chat/completions",
      `{"model":"m","messages":[],"response_format":{"type":"json_schema","json_schema":{"name":"bad name","schema":{}}}}`
    )
    expect(got.body).toContain(`"param":"response_format"`)
  })
})

test("chat model kind rejections", async () => {
  let got = await post(
    "/v1/chat/completions",
    JSON.stringify({ model: DECISION_MODEL, messages: [{ role: "user", content: "hi" }] })
  )
  expect(got.status).toBe(400)
  expect(got.body).toContain("decision model")
  got = await post(
    "/v1/chat/completions",
    JSON.stringify({ model: EMBEDDING_MODEL, messages: [{ role: "user", content: "hi" }] })
  )
  expect(got.status).toBe(400)
  expect(got.body).toContain("embeddings only")
  got = await post("/v1/systemone", `{"model":"${CHAT_MODEL}","state":null,"questions":{"q":{"type":"noul"}}}`)
  expect([got.status, got.code]).toEqual([400, "unsupported_model_capability"])
  got = await post("/v1/embeddings", `{"model":"${DECISION_MODEL}","input":"x"}`)
  expect(got.status).toBe(400)
  expect(got.body).toContain("decision model")
})

describe("structured output rejections", () => {
  const wrap = (schema: string) =>
    `{"model":"${CHAT_MODEL}","messages":[{"role":"user","content":"x"}],"response_format":{"type":"json_schema","json_schema":{"name":"s","schema":${schema}}}}`
  test.each([
    [`{"type":"object","properties":{"a":{"type":"string"}},"required":["a"],"additionalProperties":false}`, ""],
    [
      `{"type":"object","properties":{"a":{"type":"string","pattern":"x"}},"required":["a"],"additionalProperties":false}`,
      "unsupported_json_schema"
    ],
    [`{"type":"object","properties":{"a":{"type":"string"}},"required":["a"]}`, "unsupported_json_schema"],
    [`{"type":"object","foo":1}`, "invalid_json_schema"],
    [`{"type":"strng"}`, "invalid_json_schema"],
    [`{"type":"object","properties":{},"required":["missing"],"additionalProperties":false}`, "invalid_json_schema"],
    [`{"type":"array","items":{"type":"string"}}`, "unsupported_json_schema"],
    [`{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object"}`, "unsupported_json_schema"]
  ])("%s", async (schema, code) => {
    const got = await post("/v1/chat/completions", wrap(schema))
    if (code === "") expect(got.status).not.toBe(400)
    else expect([got.status, got.code]).toEqual([400, code])
  })
})

test("structured output validates the completed response", async () => {
  const schema = `{"type":"object","properties":{"a":{"type":"integer","minimum":1}},"required":["a"],"additionalProperties":false}`
  const req = (reply: string) =>
    `{"model":"${CHAT_MODEL}","messages":[{"role":"user","content":"fake:reply ${reply}"}],"response_format":{"type":"json_schema","json_schema":{"name":"s","schema":${schema}}}}`
  const ok = await post("/v1/chat/completions", req(`{\\"a\\":2}`))
  expect(ok.status).toBe(200)
  expect(ok.headers.get("server-timing") ?? "").toContain("prepare;dur=")
  const bad = await post("/v1/chat/completions", req(`{\\"a\\":0}`))
  expect([bad.status, bad.code]).toEqual([502, "structured_output_validation_failed"])
})

test("chat response normalization", async () => {
  const got = await post("/v1/chat/completions", chat("fake:reasoning"))
  expect(got.status).toBe(200)
  expect(got.body).toContain(`"reasoning":"hm"`)
  expect(got.body).not.toContain("reasoning_content")
  expect(got.body).toContain(`"model":"${CHAT_MODEL}"`)
  expect(got.body).toContain("max_tokens=4096")
  const stream = await post("/v1/chat/completions", chat("fake:reasoning", { stream: true }))
  expect(stream.body).toContain(`"reasoning":"hm"`)
  expect(stream.body).not.toContain("reasoning_content")
  expect(stream.body.endsWith("data: [DONE]\n\n")).toBe(true)
  const trunc = await post("/v1/chat/completions", chat("fake:truncated", { stream: true }))
  expect(trunc.body).toContain("upstream_error")
})

test("a context overflow is OpenAI-shaped", async () => {
  const got = await post("/v1/chat/completions", chat("fake:context"))
  expect([got.status, got.code]).toEqual([400, "context_length_exceeded"])
  expect(got.body).toContain(`"param":"messages"`)
})

test("the tool gate", async () => {
  // Its own gateway: the probe that turns tools off must not have run yet.
  const own = await newGateway({ fake: true, noAuth: true })
  const send = (b: string) =>
    own.fetch("/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json" }, body: b })
  const body = `{"model":"${CHAT_MODEL}","messages":[{"role":"user","content":"x"}],"tools":[{"type":"function","function":{"name":"f","parameters":{"type":"object","properties":{"s":{"type":"string","pattern":"a|b"}}}}}],"tool_choice":{"type":"function","function":{"name":"f"}}}`
  const first = await send(body)
  await first.text()
  expect(first.status).toBe(200)
  const again = async () => {
    const res = await send(body)
    const text = await res.text()
    return {
      status: res.status,
      body: text,
      code: String((JSON.parse(text) as { error?: { code?: unknown } }).error?.code ?? "")
    }
  }
  // The fake reports no tool support once the runtime probe recorded it.
  await new Promise((r) => setTimeout(r, 300))
  const got = await again()
  expect([got.status, got.code]).toEqual([400, "unsupported_model_capability"])
  expect(got.body).toContain(`"param":"tools"`)
})

test("embeddings and systemone", async () => {
  let got = await post("/v1/embeddings", `{"model":"${EMBEDDING_MODEL}","input":["a","b"]}`)
  expect(got.status).toBe(200)
  expect(got.body).toContain(`"model":"${EMBEDDING_MODEL}"`)
  expect((await post("/v1/embeddings", `{"model":"${EMBEDDING_MODEL}","input":[1,"a"]}`)).code).toBe(
    "validation_failed"
  )
  got = await post("/v1/systemone", `{"model":"${DECISION_MODEL}","state":"x","questions":{"done":{"type":"noul"}}}`)
  expect(got.status).toBe(200)
  expect(got.body).toContain(`"noul"`)
  for (const body of [
    `{"model":"${DECISION_MODEL}","state":1,"questions":{}}`,
    `{"model":"${DECISION_MODEL}","state":null,"questions":{"q":{"type":"choice","criteria":{"a":null}}}}`,
    `{"model":"${DECISION_MODEL}","state":null,"questions":{"q":{"type":"score","criteria":["a"]}}}`,
    `{"model":"${DECISION_MODEL}","state":null,"files":["x"],"questions":{"q":{"type":"noul"}}}`,
    `{"model":"${DECISION_MODEL}","state":null,"extra":1,"questions":{"q":{"type":"noul"}}}`
  ]) {
    expect([body, (await post("/v1/systemone", body)).code]).toEqual([body, "validation_failed"])
  }
}, 30_000)
