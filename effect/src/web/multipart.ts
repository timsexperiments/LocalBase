// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The multipart bodies the UI sends the API in-process (Go's mime/multipart.Writer): WriteField,
 * CreateFormFile and CreatePart, laid out as Go lays them out, with a random boundary.
 */
import { randomBytes } from "node:crypto"
import type { MultipartField } from "./lab.ts"

const quoteEscape = (s: string): string => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')

/** A multipart/form-data body and its content type. */
export const multipartBody = (fields: ReadonlyArray<MultipartField>): { body: Uint8Array; ctype: string } => {
  const boundary = randomBytes(30).toString("hex")
  const enc = new TextEncoder()
  const chunks: Array<Uint8Array> = []
  fields.forEach((f, i) => {
    let head = (i === 0 ? "" : "\r\n") + `--${boundary}\r\n`
    if (f.filename !== undefined) {
      head += `Content-Disposition: form-data; name="${quoteEscape(f.name)}"; filename="${quoteEscape(f.filename)}"\r\n`
      head += `Content-Type: ${f.ctype ?? "application/octet-stream"}\r\n`
    } else {
      head += `Content-Disposition: form-data; name="${quoteEscape(f.name)}"\r\n`
    }
    chunks.push(enc.encode(head + "\r\n"))
    chunks.push(typeof f.value === "string" ? enc.encode(f.value) : f.value)
  })
  chunks.push(enc.encode(`\r\n--${boundary}--\r\n`))
  const n = chunks.reduce((a, c) => a + c.length, 0)
  const body = new Uint8Array(n)
  let off = 0
  for (const c of chunks) {
    body.set(c, off)
    off += c.length
  }
  return { body, ctype: "multipart/form-data; boundary=" + boundary }
}
