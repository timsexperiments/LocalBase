// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/gateway/runs/toolcalls_test.go, lab_test.go, form_test.go and fuzz_test.go: folding chunks
 * into a run's output, and the model a body names.
 */
import { describe, expect, test } from "bun:test"
import { MAX_FORM_PARTS } from "../../../src/gateway/httpx/multipart.ts"
import { CHAT_TARGET, RUN_MAX_TOOL_CALLS } from "../../../src/gateway/runs/runs.ts"
import { Run } from "../../../src/gateway/runs/manager.ts"
import { requestModel } from "../../../src/gateway/runs/model.ts"
import { addChunk, emptyOutput } from "../../../src/gateway/runs/output.ts"
import { marshalGo } from "../../../src/obs/json.ts"

const enc = new TextEncoder()

const toolDelta = (index: unknown, id: string, args: string) => {
  const call: Record<string, unknown> = { id, function: { name: "", arguments: args } }
  if (index !== undefined) call["index"] = index
  return { choices: [{ index: 0, delta: { tool_calls: [call] } }] }
}

describe("tool calls", () => {
  // The index comes from the backend: it must not decide how much the gateway allocates.
  test.each([
    ["huge", 1_000_000],
    ["past limit", RUN_MAX_TOOL_CALLS],
    ["negative", -1],
    ["fractional", 1.5]
  ])("%s", (_name, index) => {
    const o = emptyOutput()
    addChunk(o, toolDelta(index, "x", "{}"))
    expect(o.toolCalls.length).toBe(0)
  })

  test("no index is the first call, and the last slot still works", () => {
    const o = emptyOutput()
    addChunk(o, toolDelta(undefined, "first", ""))
    addChunk(o, toolDelta(RUN_MAX_TOOL_CALLS - 1, "last", "{}"))
    expect(o.toolCalls.length).toBe(RUN_MAX_TOOL_CALLS)
    expect(o.toolCalls[0]?.["id"]).toBe("first")
    expect(o.toolCalls[RUN_MAX_TOOL_CALLS - 1]?.["id"]).toBe("last")
  })

  // A snapshot is encoded after deltas keep arriving: it must share nothing that they change.
  test("a view owns its tool calls", () => {
    const r = new Run({ target: CHAT_TARGET })
    addChunk(r.output, toolDelta(0, "a", `{"x"`))
    const v = r.view(true)
    const before = marshalGo(v["output"])
    addChunk(r.output, toolDelta(0, "b", `:1}`))
    expect(marshalGo(v["output"])).toBe(before)
    expect(before).toBe(
      `{"content":"","toolCalls":[{"function":{"arguments":"{\\"x\\"","name":""},"id":"a","type":"function"}]}`
    )
  })

  // Go's -race test of views encoded while deltas arrive: here they interleave, one at a time.
  test("views interleaved with deltas", () => {
    const r = new Run({ target: CHAT_TARGET })
    const views: Array<Record<string, unknown>> = []
    for (let i = 0; i < 2000; i++) {
      addChunk(r.output, toolDelta(i % 4, "id", "x"))
      if (i % 100 === 0) views.push(r.view(true))
    }
    for (const v of views) expect(() => marshalGo(v)).not.toThrow()
    expect(r.output.toolCalls.map((c) => c.function.arguments.length)).toEqual([500, 500, 500, 500])
  })

  test("chunks fold into content, reasoning, finish reason and usage", () => {
    const o = emptyOutput()
    addChunk(o, { choices: [{ index: 0, delta: { content: "a", reasoning: "r" } }] })
    addChunk(o, { choices: [{ index: 1, delta: { content: "other choice" } }] })
    addChunk(o, { choices: [{ delta: { content: "b" }, finish_reason: "stop" }], usage: { total_tokens: 3 } })
    expect(o).toMatchObject({ content: "ab", reasoning: "r", finishReason: "stop", usage: { total_tokens: 3 } })
  })
})

describe("the request's model", () => {
  // The indicator's model comes from a JSON body or a multipart field.
  test("json, multipart and junk", () => {
    // As Go's multipart.Writer writes it: a file, then the model.
    const boundary = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab"
    const body = enc.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\nRIFF\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-base-q8_0\r\n--${boundary}--\r\n`
    )
    expect(requestModel("multipart/form-data; boundary=" + boundary, body)).toBe("whisper-base-q8_0")
    expect(requestModel("application/json", enc.encode(`{"model":"m1","input":"x"}`))).toBe("m1")
    expect(requestModel("multipart/form-data; boundary=x", enc.encode("junk"))).toBe("")
    expect(requestModel("application/json", enc.encode(`{"MODEL":"m2"}`))).toBe("m2")
    expect(requestModel("application/json", enc.encode(`{"model":5}`))).toBe("")
  })

  const FORM_TYPE = "multipart/form-data; boundary=b"
  /** gatewaytest.FormOf: a form of n empty parts called x, then the parts given. */
  const formOf = (n: number, ...more: Array<string>) =>
    enc.encode(`--b\r\nContent-Disposition: form-data; name="x"\r\n\r\n\r\n`.repeat(n) + more.join("") + "--b--\r\n")

  test("a form's model is found within the limit", () => {
    const model = `--b\r\nContent-Disposition: form-data; name="model"\r\n\r\nthe-model\r\n`
    expect(requestModel(FORM_TYPE, formOf(MAX_FORM_PARTS - 1, model))).toBe("the-model")
    expect(requestModel(FORM_TYPE, formOf(MAX_FORM_PARTS, model))).toBe("")
  })

  // Go bounds what this allocates; here the part limit bounds the time it takes.
  test("finding a form's model at the body limit costs little", () => {
    const smallest = "--b\r\n\r\n\r\n"
    for (const size of [1 << 20, 25 << 20]) {
      const body = enc.encode(smallest.repeat(Math.floor(size / smallest.length)))
      const started = performance.now()
      expect(requestModel(FORM_TYPE, body)).toBe("")
      expect(performance.now() - started).toBeLessThan(2000)
    }
  })

  // FuzzRequestModel: the seeds (gatewaytest.MultipartSeeds) and mutations of them never throw.
  test("fuzz: seeds and their mutations never throw", () => {
    const B = "BOUNDARY"
    const part = (name: string, filename: string, body: string) =>
      filename !== ""
        ? `--${B}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\n\r\n${body}\r\n`
        : `--${B}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${body}\r\n`
    const seeds: Array<[string, string]> = [
      [B, ""],
      [B, part("model", "", "m") + part("file", "a.wav", "x") + `--${B}--\r\n`],
      [B, part("image[]", "a.png", "x") + part("image[]", "", "y")],
      ["", "--\r\n"],
      [`a"b`, `--a"b\r\n\r\n`]
    ]
    expect(requestModel("multipart/form-data; boundary=" + B, enc.encode(seeds[1]?.[1] ?? ""))).toBe("m")
    let seed = 11
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    for (let i = 0; i < 3000; i++) {
      const [b, text] = seeds[rnd(seeds.length)] ?? ["", ""]
      const body = Array.from(enc.encode(text))
      for (let k = rnd(6); k > 0; k--) {
        const at = rnd(body.length + 1)
        switch (rnd(3)) {
          case 0:
            body.splice(at, 0, rnd(256))
            break
          case 1:
            body.splice(at, 1)
            break
          default:
            body.splice(at, 0, ...enc.encode(["\r\n", "--", b, '"', "model", ";"][rnd(6)] ?? ""))
        }
      }
      expect(() => requestModel("multipart/form-data; boundary=" + b, Uint8Array.from(body))).not.toThrow()
    }
  })
})
