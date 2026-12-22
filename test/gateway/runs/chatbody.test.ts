// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { ApiError } from "../../../src/gateway/httpx/errors.ts"
import { streamingChatBody } from "../../../src/gateway/runs/chatbody.ts"

describe("chat run body", () => {
  test.each([
    [`{"a":1}`, { a: 1, stream: true, stream_options: { include_usage: true } }],
    [
      `{"stream":false,"stream_options":{"x":1,"include_usage":false}}`,
      { stream: true, stream_options: { x: 1, include_usage: true } }
    ],
    [`{"stream_options":[1]}`, { stream: true, stream_options: { include_usage: true } }]
  ])("%s is made to stream with usage", (text, want) => {
    const body = streamingChatBody(text)
    if (typeof body !== "string") throw body
    expect(JSON.parse(body)).toEqual(want)
  })

  test.each([
    [`{`, "Invalid JSON payload."],
    [`{"a":1} x`, "Invalid JSON payload."],
    [`[1]`, "Validation failed: : Invalid input: expected object, received array"],
    [`null`, "Validation failed: : Invalid input: expected object, received null"]
  ])("%s is refused", (text, message) => {
    const e = streamingChatBody(text)
    expect(e).toBeInstanceOf(ApiError)
    expect(e instanceof ApiError ? e.message : "").toBe(message)
  })
})
