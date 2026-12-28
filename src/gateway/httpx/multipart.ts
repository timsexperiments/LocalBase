// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Bounded multipart/form-data bodies. */
import { Data } from "effect"
import { utf8Text } from "./encode.ts"
import { parseMediaType } from "./mediatype.ts"

/** Every part costs memory however little is in it, so the body limit alone isn't enough. */
export const MAX_FORM_PARTS = 1000

export interface FormPart {
  readonly value: string
  readonly file: Uint8Array
  readonly filename: string
  /** From the filename's extension; the part's own header is ignored. "" when unknown. */
  readonly ctype: string
  readonly isFile: boolean
}

export type Form = Map<string, Array<FormPart>>

export class MultipartError extends Data.TaggedError("MultipartError")<{ readonly message: string }> {}

const fail = (message: string): never => {
  throw new MultipartError({ message })
}

const fileType = (filename: string): string => {
  const extension = /.\.([A-Za-z0-9]+)$/.exec(filename)?.[1]
  if (extension === undefined) return ""
  const type = Bun.file("upload." + extension.toLowerCase()).type.split(";", 1)[0] ?? ""
  return type === "application/octet-stream" ? "" : type
}

const formPart = (filename: string | undefined, content: Uint8Array): FormPart =>
  filename === undefined
    ? { value: utf8Text(content), file: new Uint8Array(), filename: "", ctype: "", isFile: false }
    : { value: "", file: content, filename, ctype: fileType(filename), isFile: true }

const parse = (boundary: string, body: Buffer, most: number): Form => {
  const dashed = "--" + boundary
  const delimiter = "\r\n" + dashed
  const form: Form = new Map()
  let at = body.indexOf(dashed) === 0 ? 0 : body.indexOf(delimiter) + 2
  if (at === 1) return fail("no boundary")
  at += Buffer.byteLength(dashed)
  for (let parts = 1; ; parts++) {
    if (body[at] === 0x2d && body[at + 1] === 0x2d) return form
    while (body[at] === 0x20 || body[at] === 0x09) at++
    if (body[at] !== 0x0d || body[at + 1] !== 0x0a) return fail("malformed boundary line")
    if (parts > most) return fail("too many parts")
    // Searching from the boundary line's own CRLF finds a part without headers too.
    const headerEnd = body.indexOf("\r\n\r\n", at)
    if (headerEnd < 0) return fail("unterminated part headers")
    const end = body.indexOf(delimiter, headerEnd + 4)
    if (end < 0) return fail("unterminated part")
    const header = /^content-disposition:(.*)$/im.exec(utf8Text(body.subarray(at, headerEnd)))?.[1] ?? ""
    const disposition = parseMediaType(header)
    const named = disposition.mediatype === "form-data"
    const name = (named ? disposition.params.get("name") : undefined) ?? ""
    const part = formPart(disposition.params.get("filename"), body.subarray(headerEnd + 4, end))
    const list = form.get(name)
    if (list === undefined) form.set(name, [part])
    else list.push(part)
    at = end + Buffer.byteLength(delimiter)
  }
}

/** The form's values per field, in order, or why it can't be read. Files are views into the body. */
export const readMultipart = (
  contentType: string,
  body: Uint8Array,
  most = MAX_FORM_PARTS
): { readonly form: Form } | { readonly error: MultipartError } => {
  const { mediatype, params } = parseMediaType(contentType)
  const boundary = params.get("boundary") ?? ""
  if (mediatype !== "multipart/form-data" || boundary === "") {
    return { error: new MultipartError({ message: "not multipart" }) }
  }
  try {
    return { form: parse(boundary, Buffer.from(body.buffer, body.byteOffset, body.byteLength), most) }
  } catch (error) {
    if (error instanceof MultipartError) return { error }
    throw error
  }
}
