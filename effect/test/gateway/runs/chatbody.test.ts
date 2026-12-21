// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A chat run's body as Go's readRunBody writes it: httpx.ReadJSON with UseNumber, then json.Marshal.
 */
import { describe, expect, test } from "bun:test"
import { markNumbers, streamingChatBody } from "../../../src/gateway/runs/chatbody.ts"
import { ApiError } from "../../../src/gateway/httpx/errors.ts"

describe("chat body", () => {
  test.each([
    [`{"a":1}`, `{"a":"#1"}`],
    [`[-0.5e-3, 10,0]`, `["#-0.5e-3", "#10","#0"]`],
    [`{"s":"1 \\" 2","t":3}`, `{"s":"1 \\" 2","t":"#3"}`],
    [`{"s":"\\\\","t":-12E+4}`, `{"s":"\\\\","t":"#-12E+4"}`],
    [`[true,null,"x"]`, `[true,null,"x"]`]
  ])("markNumbers(%p)", (text, want) => {
    expect(markNumbers(text, "#")).toBe(want)
  })

  test("numbers keep their text", () => {
    expect(streamingChatBody(`{"seed":12345678901234567890,"t":1.0,"p":1e400,"o":{"n":[2.50]}}`)).toBe(
      `{"o":{"n":[2.50]},"p":1e400,"seed":12345678901234567890,"stream":true,"stream_options":{"include_usage":true},"t":1.0}`
    )
  })

  test("stream_options keeps its fields, and a stream:false is overridden", () => {
    expect(streamingChatBody(`{"stream":false,"stream_options":{"x":1.10,"include_usage":false}}`)).toBe(
      `{"stream":true,"stream_options":{"include_usage":true,"x":1.10}}`
    )
    expect(streamingChatBody(`{"stream_options":[1]}`)).toBe(`{"stream":true,"stream_options":{"include_usage":true}}`)
  })

  test("a string that looks like a marked number stays a string", () => {
    const out = streamingChatBody(`{"a":"lbnum00:1","b":"1"}`)
    expect(out).toBe(`{"a":"lbnum00:1","b":"1","stream":true,"stream_options":{"include_usage":true}}`)
  })

  test.each([[`{"a":01}`], [`{"a":1.}`], [`{"a":-}`], [`{"a":.5}`], [`{`], [``], [`{"a":1} x`]])(
    "%p is not JSON",
    (text) => {
      const e = streamingChatBody(text)
      expect(e).toBeInstanceOf(ApiError)
      expect(e instanceof ApiError ? e.message : "").toBe("Invalid JSON payload.")
    }
  )

  test.each([
    [`[1]`, "array"],
    [`12345678901234567890`, "number"],
    [`"x"`, "string"],
    [`null`, "null"]
  ])("%p is no object", (text, kind) => {
    const e = streamingChatBody(text)
    expect(e instanceof ApiError ? e.message : "").toBe(
      "Validation failed: : Invalid input: expected object, received " + kind
    )
  })
})
