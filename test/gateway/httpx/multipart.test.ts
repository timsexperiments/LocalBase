// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Forms as clients send them, and as someone who means harm does. */
import { expect, test } from "bun:test"
import { expectWorkInStep } from "../../growth.ts"
import { MAX_REQUEST_BYTES } from "../../../src/gateway/httpx/json.ts"
import { parseMediaType } from "../../../src/gateway/httpx/mediatype.ts"
import { MAX_FORM_PARTS, readMultipart } from "../../../src/gateway/httpx/multipart.ts"
import { cases } from "../gatewaytest.ts"

const FORM = "multipart/form-data; boundary=b"
const REFUSED = "refused"
const END = "--b--"
const part = (parameters: string, content: string) =>
  `--b\r\nContent-Disposition: form-data; ${parameters}\r\n\r\n${content}\r\n`

const read = (body: string, type = FORM) => {
  const r = readMultipart(type, new TextEncoder().encode(body))
  return "error" in r ? undefined : r.form
}

/** Each field's parts: a file as [filename, content], a plain one as its value. */
const fieldsOf = (body: string, type?: string) => {
  const form = read(body, type)
  if (form === undefined) return REFUSED
  const shown = (p: { isFile: boolean; filename: string; file: Uint8Array; value: string }) =>
    p.isFile ? [p.filename, new TextDecoder().decode(p.file)] : p.value
  return Object.fromEntries([...form].map(([name, parts]) => [name, parts.map(shown)]))
}

cases<[what: string, body: string, fields: Record<string, Array<string | Array<string>>> | string]>(
  [
    [
      "fields and files",
      part('name="m"', "1") + part('name="f"; filename="a.wav"', "x") + END,
      { m: ["1"], f: [["a.wav", "x"]] }
    ],
    ["a repeated name", part('name="x"', "") + part('name="x"', "v2") + END, { x: ["", "v2"] }],
    ["a preamble and an epilogue", "before\r\n" + part('name="a"', "1") + END + "\r\nafter", { a: ["1"] }],
    ["padding after a boundary", part('name="a"', "x").replace("--b", "--b \t") + END, { a: ["x"] }],
    ["line breaks in a value", part('name="a"', "1\r\n--\r\n2") + END, { a: ["1\r\n--\r\n2"] }],
    ["an empty filename", part('name="f"; filename=""', "x") + END, { f: [["", "x"]] }],
    ["a Windows path", part('name="f"; filename="C:\\dev\\x.json"', "x") + END, { f: [["C:\\dev\\x.json", "x"]] }],
    ["a part without headers", "--b\r\n\r\nx\r\n--b--", { "": ["x"] }],
    ["no parts", END, {}],
    ["an empty body", "", REFUSED],
    ["no closing boundary", part('name="a"', "x"), REFUSED],
    ["a part that never ends", part('name="a"', "x").trimEnd(), REFUSED],
    ["headers that never end", '--b\r\nContent-Disposition: form-data; name="a"\r\n', REFUSED],
    ["text after a boundary", "--bx\r\n\r\nx\r\n--b--", REFUSED]
  ],
  (_what, body, fields) => expect(fieldsOf(body)).toEqual(fields)
)

test.each(["application/json", "multipart/mixed; boundary=b", "multipart/form-data", ""])(
  "%p is not a form",
  (type) => {
    expect(fieldsOf(END, type)).toBe(REFUSED)
  }
)

test("a file's type comes from its name, not from what the client says", () => {
  const files = ["a.png", "b.JPG", "c.unknownext", "png"].map((n) => part(`name="f"; filename="${n}"`, "x"))
  const claimed = files.join("").replaceAll("\r\n\r\n", "\r\nContent-Type: text/html\r\n\r\n")
  expect(
    read(claimed + END)
      ?.get("f")
      ?.map((p) => p.ctype)
  ).toEqual(["image/png", "image/jpeg", "", ""])
})

test("a form has only so many parts, and one of millions is refused in step with its length", async () => {
  const formOf = (parts: number) => part('name="x"', "").repeat(parts) + END
  expect(read(formOf(MAX_FORM_PARTS))?.get("x")?.length).toBe(MAX_FORM_PARTS)
  expect(read(formOf(MAX_FORM_PARTS + 1))).toBeUndefined()
  const smallest = "--b\r\n\r\n\r\n"
  const crowded = (bytes: number) => smallest.repeat(Math.floor(bytes / smallest.length))
  expect(read(crowded(MAX_REQUEST_BYTES))).toBeUndefined()
  await expectWorkInStep(MAX_REQUEST_BYTES, crowded, read)
})

test("a mangled form is read or refused, never thrown", () => {
  const whole = part('name="model"', "m") + part('name="file"; filename="a.wav"', "x") + END
  let state = 7
  const random = (n: number) => {
    state = (state * 1103515245 + 12345) & 0x7fffffff
    return state % n
  }
  const pieces = ["\r", "\n", "-", "--", "\r\n--b", '"', ";", "=", " ", ":", "filename=", "\\"]
  for (let i = 0; i < 2000; i++) {
    let body = whole
    for (let m = 0; m <= random(4); m++) {
      const at = random(body.length + 1)
      const [insert, drop] = random(2) === 0 ? [pieces[random(pieces.length)], 0] : ["", 1]
      body = body.slice(0, at) + insert + body.slice(at + drop)
    }
    expect(() => read(body)).not.toThrow()
  }
})

const INVALID = "invalid media type"
cases<[input: string, type: string, parameters: Record<string, string> | string]>(
  [
    ['Form-Data; Name="a\\"b"', "form-data", { name: 'a"b' }],
    ['form-data; filename="C:\\dev\\x"', "form-data", { filename: "C:\\dev\\x" }],
    ["text/plain;", "text/plain", {}],
    ["text/plain; charset=utf-8;  ", "text/plain", { charset: "utf-8" }],
    ["", "", INVALID],
    ["text/", "", INVALID],
    ["text/plain/x", "", INVALID]
  ],
  (input, type, parameters) => {
    const { mediatype, params, error } = parseMediaType(input)
    expect([mediatype, error ?? Object.fromEntries(params)]).toEqual([type, parameters])
  }
)
