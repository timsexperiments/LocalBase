// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// Go behaviour the port must keep where JavaScript differs: strconv.ParseFloat, strings.TrimSpace,
// json.Unmarshal's case-insensitive keys, and a client write that fails mid-stream.
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { goParseFloat, normalizeTranscriptText } from "../../../src/gateway/infer/audio.ts"
import { relayUpstreamError } from "../../../src/gateway/infer/relay.ts"
import { validateSpeech } from "../../../src/gateway/infer/speech.ts"
import { relaySSE } from "../../../src/gateway/infer/sse.ts"
import { trimWhitespace, validateChat } from "../../../src/gateway/infer/validate.ts"

describe("goParseFloat (strconv.ParseFloat)", () => {
  // Expected values from Go 1.x strconv.ParseFloat(s, 64); undefined is an error.
  const cases: ReadonlyArray<readonly [string, number | undefined]> = [
    ["0.5", 0.5],
    [".5", 0.5],
    ["5.", 5],
    ["+.5e1", 5],
    ["1_0.5", 10.5],
    ["1e1_0", 1e10],
    ["1__0", undefined],
    ["_1", undefined],
    ["1_e5", undefined],
    ["0x1p-2", 0.25],
    ["0x_1p-2", 0.25],
    ["0X1.8P1", 3],
    ["0x.8p0", 0.5],
    ["0x1.p1", 2],
    ["0x1", undefined],
    ["0x1_p1", undefined],
    ["0b1", undefined],
    ["1e400", undefined],
    ["-1e400", undefined],
    ["1.7976931348623159e308", undefined],
    ["0x1p2000", undefined],
    ["0x1.fffffffffffff8p1023", undefined],
    ["0x1.fffffffffffff7p1023", 1.7976931348623157e308],
    ["1e-400", 0],
    ["0x1p-2000", 0],
    ["0x1P-1074", 5e-324],
    ["0x1.8p-1074", 1e-323],
    ["0x3p-1076", 5e-324],
    ["-0x1.000000000000180p0", -1.0000000000000004],
    ["infinity", Infinity],
    ["-Inf", -Infinity],
    ["infinityy", undefined],
    ["+nan", undefined],
    ["1e", undefined]
  ]
  test.each(cases)("%p", (s, want) => {
    expect(goParseFloat(s)).toBe(want as number)
  })
  test("NaN", () => expect(goParseFloat("NaN")).toBeNaN())
})

describe("strings.TrimSpace", () => {
  const BOM = String.fromCharCode(0xfeff)
  const NEL = String.fromCharCode(0x85)
  const IDEOGRAPHIC_SPACE = String.fromCharCode(0x3000)
  test("trims U+0085 and keeps U+FEFF", () => {
    expect(trimWhitespace(NEL + " a " + IDEOGRAPHIC_SPACE)).toBe("a")
    expect(trimWhitespace(BOM)).toBe(BOM)
  })
  test("a model of U+FEFF is not empty; one of U+0085 is", () => {
    const messages = [{ role: "user", content: "hi" }]
    expect(validateChat({ model: BOM, messages }).ok()).toBe(true)
    expect(validateChat({ model: NEL, messages }).message()).toContain("model: model must not be empty")
    const speech = (model: string) => validateSpeech(JSON.stringify({ model, input: "hi", voice: "v" })).issues
    expect(speech(BOM)).not.toContain("model: model must not be empty")
    expect(speech(NEL)).toContain("model: model must not be empty")
  })
  test("normalizeTranscriptText", () => {
    expect(normalizeTranscriptText(NEL + "a  b" + BOM)).toBe("a b" + BOM)
  })
})

const bodyOf = (r: ReturnType<typeof relayUpstreamError>) => {
  const b = r.body
  if (b._tag !== "Uint8Array") throw new Error("expected a body")
  return JSON.parse(new TextDecoder().decode(b.body)) as unknown
}

describe("relayUpstreamError (json.Unmarshal into Go's struct)", () => {
  test("keys match case-insensitively", () => {
    const r = relayUpstreamError(500, `{"Error":{"Message":"x","TYPE":"y","Code":3}}`, "chat")
    expect(r.status).toBe(500)
    expect(bodyOf(r)).toEqual({ error: { message: "x", type: "y", param: null, code: 3 } })
  })
  test("a repeated error object is merged", () => {
    const r = relayUpstreamError(400, `{"error":{"message":"x"},"Error":{"type":"y"}}`, "chat")
    expect(r.status).toBe(400)
    expect(bodyOf(r)).toEqual({ error: { message: "x", type: "y", param: null, code: null } })
  })
  test("a wrong shape or a number past float64 is an invalid error response", () => {
    for (const raw of [
      `{"error":"x"}`,
      `[]`,
      `{"error":{"message":"x","type":"y","code":1e400}}`,
      `{"error":{"message":"x","type":"y","param":[1e999]}}`
    ]) {
      expect(relayUpstreamError(500, raw, "chat").status).toBe(502)
    }
    // unknown keys are skipped, not converted
    expect(relayUpstreamError(500, `{"error":{"message":"x","type":"y","n":1e400}}`, "chat").status).toBe(500)
  })
})

test("a client write that fails ends the relay as response_cancelled", async () => {
  const text = `data: {"choices":[]}\n\ndata: [DONE]\n\n`
  let sent = false
  const r = await Effect.runPromise(
    relaySSE(
      Effect.sync(() => {
        if (sent) return undefined
        sent = true
        return new TextEncoder().encode(text)
      }),
      () => Effect.succeed(false),
      { modelId: "m", observe: () => {}, interrupted: () => false, eventLimit: 1 << 20, idleLimitMs: 300_000 }
    )
  )
  expect(r).toEqual({ outcome: "cancelled", source: "response_cancelled" })
})
