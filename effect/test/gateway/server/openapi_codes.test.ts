// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * openapi_codes_test.go: a code is an API, since clients branch on it. Every code the source can send
 * and every code the notes and pages name is on openapi.json's ErrorCode list, and everything on the
 * list is really sent. The Go test reads Go's syntax trees; this reads the TS source's own ways of
 * handing over a code.
 */
import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { basename, join, relative } from "node:path"
import { REPO } from "../../fixture.ts"

const SRC = join(import.meta.dir, "../../../src")

const document = JSON.parse(fs.readFileSync(join(REPO, "internal/gateway/openapi.json"), "utf8")) as {
  readonly paths: unknown
  readonly components: {
    readonly schemas: { readonly ErrorCode: { readonly enum: Array<string> } }
    readonly responses: unknown
  }
}
const ENUM = document.components.schemas.ErrorCode.enum

const FIX = "Fix: the list is components.schemas.ErrorCode in internal/gateway/openapi.json."

/** Directories that hold no code a request can get back (notErrorCodePackages). */
const NOT_ERROR_CODE_DIRS: Record<string, string> = {
  cli: "Its codes describe a command's result",
  diagnostics: "Its codes mark the parts of a bundle the command couldn't fill",
  web: "It reads codes, for what its pages say"
}

/** Files outside those that are likewise no API (main.ts is the CLI's entry point). */
const NOT_ERROR_CODE_FILES: Record<string, string> = {
  "main.ts": "The CLI's envelope, which describes a command's result"
}

const VIDEO_CLIENT_ONLY =
  "video client errors. Nothing outside the video client reads them, and a job reports video_generation_failed"

/** Codes the scan finds that no request gets back. Each says why. */
const NOT_ERROR_CODES: Record<string, string> = {
  backend_media_too_large: VIDEO_CLIENT_ONLY,
  backend_request_failed: VIDEO_CLIENT_ONLY,
  backend_response_invalid: VIDEO_CLIENT_ONLY,
  backend_response_too_large: VIDEO_CLIENT_ONLY,
  invalid_base_url: VIDEO_CLIENT_ONLY,
  invalid_job_id: VIDEO_CLIENT_ONLY,
  client_closed_request: "The request log's code for a client that left: no answer reaches it",
  string: "The type of an error's code in a decoding shape (goFields)"
}

/** Codes beside a status in the notes that aren't this gateway's (notDocumentedCodes). */
const NOT_DOCUMENTED_CODES: Record<string, string> = {
  gateway_error: "What the TS build answered, in a note comparing the two",
  in_flight: "A field of a 409's body",
  invalid_request_error: "An error.type",
  server_error: "An error.type, and what a backend said",
  memory_pressure: "A reason in the logs, which the page says beside the 503 it explains"
}

const SHAPE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/

const sources = (dir: string): Array<string> =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name)
    if (e.isDirectory()) return e.name in NOT_ERROR_CODE_DIRS ? [] : sources(p)
    return e.name.endsWith(".ts") && !(relative(SRC, p) in NOT_ERROR_CODE_FILES) ? [p] : []
  })

/**
 * The codes the source hands over, and where: `code: "x"` (an error's fields, a table's rows), a
 * body written out by hand (`"code":"x"`), and a comparison with a code (`e.code === "x"`).
 */
const sourceErrorCodes = (): Map<string, string> => {
  const handed =
    /\b(?:code|errorCode)\??: *"([a-z][a-z0-9_]*)"|"code": *"([a-z][a-z0-9_]*)"|(?<!typeof [\w.]*)\b[\w.]*[cC]ode [!=]== *"([a-z][a-z0-9_]*)"/g
  const found = new Map<string, string>()
  for (const file of sources(SRC)) {
    const text = fs.readFileSync(file, "utf8")
    for (const m of text.matchAll(handed)) {
      const code = m[1] ?? m[2] ?? m[3] ?? ""
      if (SHAPE.test(code) && !found.has(code)) {
        found.set(code, `${relative(SRC, file)}:${text.slice(0, m.index).split("\n").length}`)
      }
    }
  }
  return found
}

/** Every string literal in the source shaped like a code: where a listed code must appear. */
const sourceLiterals = (): Set<string> => {
  const out = new Set<string>()
  for (const file of sources(SRC)) {
    for (const m of fs.readFileSync(file, "utf8").matchAll(/["'`]([a-z][a-z0-9]*(?:_[a-z0-9]+)*)["'`]/g)) {
      out.add(m[1] ?? "")
    }
  }
  return out
}

/** A code said beside its status: `400 some_code`, 400 `some_code`, `400` with `some_code`. */
const DOCUMENTED = /\b[45][0-9][0-9]`?(?: with| and)? `?([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/g

const documentedErrorCodes = (): Map<string, string> => {
  const docs = join(REPO, "docs")
  const design = join(docs, "DESIGN.md")
  const pages = fs
    .readdirSync(docs)
    .filter((n) => n.endsWith(".md"))
    .map((n) => join(docs, n))
    .filter((p) => p !== design)
    .sort()
  expect(pages.length).toBeGreaterThan(0)
  const found = new Map<string, string>()
  for (const p of [design, ...pages]) {
    fs.readFileSync(p, "utf8")
      .split("\n")
      .forEach((line, i) => {
        for (const m of line.matchAll(DOCUMENTED)) {
          const code = m[1] ?? ""
          if (!found.has(code)) found.set(code, `${basename(p)}:${i + 1}`)
        }
      })
  }
  return found
}

test("openapi lists every error code", () => {
  expect(ENUM).toEqual([...ENUM].sort())
  const source = sourceErrorCodes()
  // Far fewer means the scan has stopped reading the source.
  expect(source.size).toBeGreaterThanOrEqual(50)
  const problems: Array<string> = []
  for (const [code, where] of [...source].sort()) {
    const excluded = code in NOT_ERROR_CODES
    const listed = ENUM.includes(code)
    if (excluded && listed) problems.push(`${code} is on the list and in NOT_ERROR_CODES (${NOT_ERROR_CODES[code]})`)
    if (!excluded && !listed) problems.push(`${code} is sent (${where}) and isn't on the list. ${FIX}`)
  }
  for (const code of Object.keys(NOT_ERROR_CODES)) {
    if (!source.has(code)) problems.push(`NOT_ERROR_CODES has ${code}, which the source no longer has`)
  }
  const literals = sourceLiterals()
  for (const code of ENUM) {
    if (!literals.has(code)) problems.push(`${code} is on the list, and the source never says it. ${FIX}`)
  }
  for (const [code, where] of [...documentedErrorCodes()].sort()) {
    if (!(code in NOT_DOCUMENTED_CODES) && !ENUM.includes(code)) {
      problems.push(`${code} is named as an answer (${where}) and isn't on the list. ${FIX}`)
    }
  }
  expect(problems).toEqual([])
})

// The list and a route's own words have to agree: a code a route mentions is on the list.
test("openapi routes name only listed codes", () => {
  const backticked = /`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g
  const problems: Array<string> = []
  const walk = (where: string, v: unknown): void => {
    if (Array.isArray(v)) {
      for (const inner of v) walk(where, inner)
      return
    }
    if (typeof v !== "object" || v === null) return
    for (const [k, inner] of Object.entries(v)) {
      if (
        k === "description" &&
        typeof inner === "string" &&
        (where.includes("/responses/") || where.startsWith("responses/"))
      ) {
        for (const m of inner.matchAll(backticked)) {
          if (!ENUM.includes(m[1] ?? "")) problems.push(`${where} names ${m[1]}, which isn't on the list. ${FIX}`)
        }
      }
      walk(`${where}/${k}`, inner)
    }
  }
  walk("", document.paths)
  walk("responses", document.components.responses)
  expect(problems).toEqual([])
})
