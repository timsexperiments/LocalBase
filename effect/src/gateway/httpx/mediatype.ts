// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Content-Type and Content-Disposition headers. */

export interface MediaType {
  /** Lower case, "" when there is none. */
  readonly mediatype: string
  readonly params: ReadonlyMap<string, string>
  readonly error: string | undefined
}

const TOKEN = "[!#$%&'*+\\-.^_`|~0-9A-Za-z]+"
const TYPE = new RegExp(`^${TOKEN}(/${TOKEN})?$`)
const PARAM = /;\s*([^\s;="]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^\s;"]*))/g

export const parseMediaType = (input: string): MediaType => {
  const mediatype = (input.split(";", 1)[0] ?? "").trim().toLowerCase()
  const params = new Map<string, string>()
  if (!TYPE.test(mediatype)) return { mediatype: "", params, error: "invalid media type" }
  // Only quotes and backslashes are unescaped: some clients send Windows paths as they are.
  for (const [, key = "", quoted, plain = ""] of input.matchAll(PARAM)) {
    params.set(key.toLowerCase(), quoted?.replace(/\\(["\\])/g, "$1") ?? plain)
  }
  return { mediatype, params, error: undefined }
}
