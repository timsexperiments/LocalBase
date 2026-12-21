// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/gateway/httpx/multipart_test.go, multipart_fuzz_test.go, filetype_test.go, and the forms Go
 * reads (testdata/multipart-go.json, written by testdata/gomultipart from multipart-cases.json).
 */
import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { MAX_REQUEST_BYTES } from "../../../src/gateway/httpx/json.ts"
import { fileTypeOf, loadTable, parseMediaType } from "../../../src/gateway/httpx/mediatype.ts"
import { MAX_FORM_PARTS, readMultipart } from "../../../src/gateway/httpx/multipart.ts"

/** gatewaytest.FormType and FormOf: n empty parts called x, then the parts given. */
const FORM_TYPE = "multipart/form-data; boundary=b"
const formOf = (n: number, ...more: ReadonlyArray<string>): Uint8Array =>
  new TextEncoder().encode(
    `--b\r\nContent-Disposition: form-data; name="x"\r\n\r\n\r\n`.repeat(n) + more.join("") + "--b--\r\n"
  )

describe("multipart", () => {
  test("a form up to the limit is read", () => {
    const r = readMultipart(FORM_TYPE, formOf(MAX_FORM_PARTS))
    if ("error" in r) throw r.error
    expect(r.form.get("x")?.length).toBe(MAX_FORM_PARTS)
  })

  test("a form past the limit is refused", () => {
    expect("error" in readMultipart(FORM_TYPE, formOf(MAX_FORM_PARTS + 1))).toBe(true)
  })

  test("the limit is the stated one", () => {
    expect(MAX_FORM_PARTS).toBe(1000)
  })

  // Parts cost memory however little is in them, and a form at the body limit holds millions of the
  // smallest. Reading stops at the limit, so the largest costs about what the smallest does.
  test("a form at the body limit costs little", () => {
    const smallest = "--b\r\n\r\n\r\n"
    const time = (size: number) => {
      const body = new TextEncoder().encode(smallest.repeat(Math.floor(size / smallest.length)))
      const began = performance.now()
      expect("error" in readMultipart(FORM_TYPE, body)).toBe(true)
      return performance.now() - began
    }
    time(1 << 20)
    expect(time(MAX_REQUEST_BYTES)).toBeLessThan(1000)
  })

  const SEED_BOUNDARY = "BOUNDARY"
  const part = (name: string, filename: string, body: string) =>
    filename !== ""
      ? `--${SEED_BOUNDARY}\r\nContent-Disposition: form-data; name=${JSON.stringify(name)}; filename=${JSON.stringify(filename)}\r\n\r\n${body}\r\n`
      : `--${SEED_BOUNDARY}\r\nContent-Disposition: form-data; name=${JSON.stringify(name)}\r\n\r\n${body}\r\n`
  // gatewaytest.MultipartSeeds.
  const seeds: ReadonlyArray<readonly [string, string]> = [
    [SEED_BOUNDARY, ""],
    [SEED_BOUNDARY, part("model", "", "m") + part("file", "a.wav", "x") + "--" + SEED_BOUNDARY + "--\r\n"],
    [SEED_BOUNDARY, part("image[]", "a.png", "x") + part("image[]", "", "y")],
    ["", "--\r\n"],
    [`a"b`, `--a"b\r\n\r\n`]
  ]

  // FuzzMultipart: no form, however malformed, makes reading it fail other than with an error. There is
  // no fuzzer: the seeds and mutations of them run as an ordinary test.
  test("fuzz: seeds and their mutations never throw", () => {
    let seed = 7
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    const pieces = ["\r", "\n", "-", "--", "\r\n--BOUNDARY", '"', ";", "=", " ", ":", "filename=", "*", "'", "%", "\\"]
    for (let i = 0; i < 2000; i++) {
      const [b, body] = seeds[rnd(seeds.length)] ?? ["", ""]
      let s = body
      for (let m = 0; m < 1 + rnd(4); m++) {
        const at = rnd(s.length + 1)
        s =
          rnd(2) === 0
            ? s.slice(0, at) + (pieces[rnd(pieces.length)] ?? "") + s.slice(at)
            : s.slice(0, at) + s.slice(at + 1)
      }
      const r = readMultipart("multipart/form-data; boundary=" + b, new TextEncoder().encode(s))
      expect("form" in r || "error" in r).toBe(true)
    }
  })

  test("the seeds read as Go reads them", () => {
    const form = readMultipart(
      "multipart/form-data; boundary=" + SEED_BOUNDARY,
      new TextEncoder().encode(seeds[1]?.[1])
    )
    if ("error" in form) throw form.error
    expect(form.form.get("model")?.[0]?.value).toBe("m")
    const file = form.form.get("file")?.[0]
    expect(file?.isFile).toBe(true)
    expect(file?.filename).toBe("a.wav")
    expect(new TextDecoder().decode(file?.file)).toBe("x")
    // No closing boundary: cut short.
    expect(
      "error" in
        readMultipart("multipart/form-data; boundary=" + SEED_BOUNDARY, new TextEncoder().encode(seeds[2]?.[1]))
    ).toBe(true)
  })

  // Each case as Go's ReadMultipart read it: boundaries in either line ending, preambles and
  // epilogues, RFC 2231 file names, folded headers, refused headers, cut-short forms.
  test("forms read as Go reads them", async () => {
    const dir = join(import.meta.dir, "testdata")
    const cases: Array<[string, string]> = await Bun.file(join(dir, "multipart-cases.json")).json()
    type Expected = { form?: Record<string, Array<{ filename: string; ctype: string }>> }
    const want: Expected[] = await Bun.file(join(dir, "multipart-go.json")).json()
    expect(want).toHaveLength(cases.length)
    // The checked-in Go run used macOS's Apache mime.types, which overrides
    // the built-in WAV type. A Linux globs2 database preserves Go's audio/wav.
    const wav = loadTable().lower.get(".wav")
    for (const result of want) {
      for (const parts of Object.values(result.form ?? {})) {
        for (const p of parts) if (p.filename.toLowerCase().endsWith(".wav")) p.ctype = wav ?? "audio/wav"
      }
    }
    cases.forEach(([ct, body], i) => {
      const r = readMultipart(ct, new TextEncoder().encode(body))
      let got: unknown = { error: true }
      if ("form" in r) {
        const form: Record<string, unknown> = {}
        for (const k of [...r.form.keys()].sort()) {
          form[k] = (r.form.get(k) ?? []).map((p) => ({
            value: p.value,
            file: Buffer.from(p.file).toString("base64"),
            filename: p.filename,
            ctype: p.ctype,
            isFile: p.isFile
          }))
        }
        got = { form }
      }
      expect({ i, got }).toEqual({ i, got: want[i] })
    })
  })
})

describe("file types", () => {
  test.each([
    ["a.png", "image/png"],
    ["x.PNG", "image/png"],
    ["x.jpe", "image/jpeg"],
    ["a.b.JPG", "image/jpeg"],
    ["image", ""],
    [".png", ""],
    ["x.", ""],
    ["", ""]
  ])("%p is %p", (name, want) => {
    expect(fileTypeOf(name)).toBe(want)
  })

  test("known extensions have a type", () => {
    expect(fileTypeOf("x.gif")).not.toBe("")
  })

  test("Go media defaults are available even without a system MIME database", () => {
    const builtIn = loadTable([], []).lower
    expect(builtIn.get(".wav")).toBe("audio/wav")
    expect(builtIn.get(".bin")).toBe("application/octet-stream")
    expect(builtIn.get(".txt")).toBe("text/plain; charset=utf-8")
    expect(builtIn.get(".mp3")).toBe("audio/mpeg")
    expect(builtIn.get(".webm")).toBe("audio/webm")
  })

  test("the system's table is read as Go reads it", () => {
    const dir = join(import.meta.dir, "testdata")
    const t = loadTable([], [join(dir, "mime.types")])
    expect(t.lower.get(".dms")).toBe("application/octet-stream")
    expect(t.lower.get(".wav")).toBe("audio/x-wav")
    expect(t.lower.get(".txt")).toBe("text/plain; charset=utf-8")
    expect(t.lower.get(".gif")).toBe("image/gif")
    expect(t.lower.get(".json")).toBe("application/json") // built in
    expect(t.lower.get(".css")).toBe("text/x-overridden; charset=utf-8") // mime.types overrides
    const globs = loadTable([join(dir, "globs2")], [join(dir, "mime.types")])
    expect(globs.lower.get(".css")).toBe("text/css; charset=utf-8") // globs2 keeps what is known
    expect(globs.lower.get(".weird")).toBe("application/x-weird")
    expect(globs.lower.get(".wav")).toBe("audio/wav")
    expect(globs.lower.get(".bin")).toBe("application/octet-stream")
    expect(globs.lower.get(".dms")).toBeUndefined() // a globs2 database replaces mime.types
  })
})

describe("media types", () => {
  test.each([
    ["multipart/form-data; boundary=b", "multipart/form-data", { boundary: "b" }],
    ['Form-Data; Name="a\\"b"', "form-data", { name: 'a"b' }],
    ['form-data; filename="C:\\dev\\x"', "form-data", { filename: "C:\\dev\\x" }],
    ["form-data; filename*=UTF-8''%E2%82%AC", "form-data", { filename: "€" }],
    ["form-data; filename*=latin1''x", "form-data", {}],
    ["form-data; a*0=x; a*1*=%41; a*2=z", "form-data", { a: "xAz" }],
    ["text/plain;", "text/plain", {}],
    ["text/plain; charset=utf-8;  ", "text/plain", { charset: "utf-8" }]
  ])("%p", (input, mediatype, params) => {
    const m = parseMediaType(input)
    expect(m.error).toBeUndefined()
    expect(m.mediatype).toBe(mediatype)
    expect(Object.fromEntries(m.params ?? [])).toEqual(params)
  })

  test.each([
    ["", "mime: no media type"],
    ["text/", "mime: expected token after slash"],
    ["text/plain/x", "mime: unexpected content after media subtype"],
    ["a; b=1; b=2", "mime: duplicate parameter name"]
  ])("%p is refused", (input, error) => {
    expect(parseMediaType(input).error).toBe(error)
  })

  test("a malformed parameter keeps the type", () => {
    const m = parseMediaType("form-data; name=")
    expect(m.mediatype).toBe("form-data")
    expect(m.params).toBeUndefined()
    expect(m.error).toBe("mime: invalid media parameter")
  })
})
