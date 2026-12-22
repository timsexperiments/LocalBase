// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { MAX_REQUEST_BYTES } from "../../../src/gateway/httpx/json.ts"
import { parseMediaType } from "../../../src/gateway/httpx/mediatype.ts"
import { MAX_FORM_PARTS, readMultipart } from "../../../src/gateway/httpx/multipart.ts"

const FORM_TYPE = "multipart/form-data; boundary=b"
const bytes = (text: string) => new TextEncoder().encode(text)

/** One part with the given Content-Disposition parameters. */
const part = (disposition: string, content: string) =>
  `--b\r\nContent-Disposition: form-data; ${disposition}\r\n\r\n${content}\r\n`

/** Each field's parts as [filename, content]; a plain field has no filename. */
const read = (contentType: string, body: string) => {
  const r = readMultipart(contentType, bytes(body))
  if ("error" in r) return "refused"
  return Object.fromEntries(
    [...r.form].map(([name, parts]) => [
      name,
      parts.map((p) => (p.isFile ? [p.filename, new TextDecoder().decode(p.file)] : [undefined, p.value]))
    ])
  )
}

describe("multipart", () => {
  test.each([
    [
      "fields and files",
      part('name="model"', "m") + part('name="file"; filename="a.wav"', "x") + "--b--\r\n",
      { model: [[undefined, "m"]], file: [["a.wav", "x"]] }
    ],
    [
      "a repeated name",
      part('name="x"', "") + part('name="x"', "v2") + "--b--",
      {
        x: [
          [undefined, ""],
          [undefined, "v2"]
        ]
      }
    ],
    [
      "a preamble and an epilogue",
      "preamble\r\n" + part('name="a"', "1") + "--b--\r\nepilogue",
      { a: [[undefined, "1"]] }
    ],
    [
      "padding after a boundary",
      '--b \t\r\nContent-Disposition: form-data; name="a"\r\n\r\nx\r\n--b--',
      {
        a: [[undefined, "x"]]
      }
    ],
    ["line breaks in a value", part('name="a"', "1\r\n--\r\n2") + "--b--", { a: [[undefined, "1\r\n--\r\n2"]] }],
    ["an empty filename", part('name="f"; filename=""', "x") + "--b--", { f: [["", "x"]] }],
    ["a Windows path", part('name="f"; filename="C:\\dev\\x.json"', "x") + "--b--", { f: [["C:\\dev\\x.json", "x"]] }],
    ["a part without headers", "--b\r\n\r\nx\r\n--b--", { "": [[undefined, "x"]] }],
    ["no parts", "--b--", {}],
    ["an empty body", "", "refused"],
    ["no closing boundary", part('name="a"', "x"), "refused"],
    ["a part that never ends", '--b\r\nContent-Disposition: form-data; name="a"\r\n\r\nno end', "refused"],
    ["headers that never end", '--b\r\nContent-Disposition: form-data; name="a"\r\n', "refused"],
    ["text after a boundary", "--bx\r\n\r\nx\r\n--b--", "refused"]
  ])("%s", (_name, body, want) => {
    expect(read(FORM_TYPE, body)).toEqual(want as never)
  })

  test.each(["application/json", "multipart/mixed; boundary=b", "multipart/form-data", ""])(
    "content type %p is not a form",
    (contentType) => {
      expect(read(contentType, "--b--")).toBe("refused")
    }
  )

  test("the content type comes from the filename, not the part", () => {
    const body = ["a.png", "b.JPG", "c.unknownext", "png"].map((n) => part(`name="f"; filename="${n}"`, "x")).join("")
    const r = readMultipart(FORM_TYPE, bytes(body + "--b--"))
    if ("error" in r) throw r.error
    expect(r.form.get("f")?.map((p) => p.ctype)).toEqual(["image/png", "image/jpeg", "", ""])
  })

  const formOf = (parts: number) => bytes(part('name="x"', "").repeat(parts) + "--b--\r\n")

  test("a form is read up to the part limit and refused past it", () => {
    expect(MAX_FORM_PARTS).toBe(1000)
    const r = readMultipart(FORM_TYPE, formOf(MAX_FORM_PARTS))
    if ("error" in r) throw r.error
    expect(r.form.get("x")?.length).toBe(MAX_FORM_PARTS)
    expect("error" in readMultipart(FORM_TYPE, formOf(MAX_FORM_PARTS + 1))).toBe(true)
  })

  // Parts cost memory however little is in them, and a form at the body limit holds millions of them.
  test("a form of tiny parts at the body limit is refused quickly", () => {
    const smallest = "--b\r\n\r\n\r\n"
    const body = bytes(smallest.repeat(Math.floor(MAX_REQUEST_BYTES / smallest.length)))
    const began = performance.now()
    expect("error" in readMultipart(FORM_TYPE, body)).toBe(true)
    expect(performance.now() - began).toBeLessThan(1000)
  })

  test("mutated forms are read or refused, never thrown", () => {
    const seed = part('name="model"', "m") + part('name="file"; filename="a.wav"', "x") + "--b--\r\n"
    let state = 7
    const random = (n: number) => {
      state = (state * 1103515245 + 12345) & 0x7fffffff
      return state % n
    }
    const pieces = ["\r", "\n", "-", "--", "\r\n--b", '"', ";", "=", " ", ":", "filename=", "\\"]
    for (let i = 0; i < 2000; i++) {
      let s = seed
      for (let m = 0; m <= random(4); m++) {
        const at = random(s.length + 1)
        s =
          random(2) === 0
            ? s.slice(0, at) + pieces[random(pieces.length)] + s.slice(at)
            : s.slice(0, at) + s.slice(at + 1)
      }
      expect(() => readMultipart(FORM_TYPE, bytes(s))).not.toThrow()
    }
  })
})

describe("media types", () => {
  test.each([
    ["multipart/form-data; boundary=b", "multipart/form-data", { boundary: "b" }],
    ['Form-Data; Name="a\\"b"', "form-data", { name: 'a"b' }],
    ['form-data; filename="C:\\dev\\x"', "form-data", { filename: "C:\\dev\\x" }],
    ["text/plain;", "text/plain", {}],
    ["text/plain; charset=utf-8;  ", "text/plain", { charset: "utf-8" }]
  ])("%p", (input, mediatype, params) => {
    const m = parseMediaType(input)
    expect(m.error).toBeUndefined()
    expect(m.mediatype).toBe(mediatype)
    expect(Object.fromEntries(m.params)).toEqual(params)
  })

  test.each(["", "text/", "text/plain/x"])("%p is refused", (input) => {
    expect(parseMediaType(input)).toMatchObject({ mediatype: "", error: "invalid media type" })
  })
})
