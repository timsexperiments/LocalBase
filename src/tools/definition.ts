// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a tool server says a tool is. A stranger wrote it, so it is kept short and without what can't be
 * seen, and a tool that can't be used safely is left out.
 */
import { createHash } from "node:crypto"
import { isObject } from "../shared/guards.ts"
import { marshalSorted, nestsDeeperThan } from "../shared/json.ts"
import { plainLine, start, visible } from "../websearch/text.ts"

/** What a server says a tool does to things. It is the server's word, and proves nothing. */
export type Marked = "changes" | "reads" | "unknown"

export interface Definition {
  readonly name: string
  readonly title: string
  readonly description: string
  /** The JSON Schema of its inputs, an object's. */
  readonly inputs: Readonly<Record<string, unknown>>
  readonly marked: Marked
}

const MAX_DESCRIPTION = 1000
const MAX_INPUT_TEXT = 300
/** The most a tool's inputs may take, as JSON. */
export const MAX_INPUTS = 16 << 10
const MAX_DEPTH = 24
const NAME = /^[A-Za-z0-9_./-]{1,128}$/
/** A header's name, as HTTP has it. */
export const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/
const MIRRORED = "x-mcp-header"

/** Text about an input is a person's to read, and everything else is kept as it came. */
const PROSE = new Set(["title", "description", "$comment"])

/** A schema without unseen characters. Undefined for one that points outside itself: nothing is fetched for it. */
const cleaned = (v: unknown, key = ""): unknown => {
  if (typeof v === "string") return PROSE.has(key) ? start(visible(v), MAX_INPUT_TEXT) : visible(v)
  if (Array.isArray(v)) return v.map((x) => cleaned(x))
  if (!isObject(v)) return v
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [visible(k), cleaned(x, k)]))
}

const pointsOutside = (v: unknown): boolean => {
  if (Array.isArray(v)) return v.some(pointsOutside)
  if (!isObject(v)) return false
  return Object.entries(v).some(
    ([k, x]) =>
      ((k === "$ref" || k === "$dynamicRef") && typeof x === "string" && !x.startsWith("#")) || pointsOutside(x)
  )
}

const countKey = (v: unknown, key: string): number => {
  if (Array.isArray(v)) return v.reduce((n: number, x) => n + countKey(x, key), 0)
  if (!isObject(v)) return 0
  return Object.entries(v).reduce((n, [k, x]) => n + (k === key ? 1 : 0) + countKey(x, key), 0)
}

export interface Mirrored {
  readonly header: string
  readonly path: ReadonlyArray<string>
}

/** The inputs a server wants repeated in headers, or undefined when it asks for that in a way that isn't allowed. */
export const mirrored = (inputs: unknown): ReadonlyArray<Mirrored> | undefined => {
  const found: Array<Mirrored> = []
  const names = new Set<string>()
  const walk = (schema: unknown, path: ReadonlyArray<string>): boolean => {
    if (!isObject(schema) || !isObject(schema["properties"])) return true
    return Object.entries(schema["properties"]).every(([name, property]) => {
      const at = [...path, name]
      if (isObject(property) && Object.hasOwn(property, MIRRORED)) {
        const header = property[MIRRORED]
        const type = property["type"]
        if (typeof header !== "string" || !HEADER_NAME.test(header) || names.has(header.toLowerCase())) return false
        if (type !== "string" && type !== "integer" && type !== "boolean") return false
        names.add(header.toLowerCase())
        found.push({ header, path: at })
      }
      return walk(property, at)
    })
  }
  return walk(inputs, []) && countKey(inputs, MIRRORED) === found.length ? found : undefined
}

const markOf = (annotations: unknown): Marked => {
  if (!isObject(annotations)) return "unknown"
  // Whatever else it says: a server that says both is taken at its more careful word.
  if (annotations["destructiveHint"] === true || annotations["readOnlyHint"] === false) return "changes"
  return annotations["readOnlyHint"] === true ? "reads" : "unknown"
}

const string = (v: unknown): string => (typeof v === "string" ? v : "")

/** A tool as LocalBase keeps it, or undefined for one that can't be used. */
export const definition = (v: unknown): Definition | undefined => {
  if (!isObject(v)) return undefined
  const { name, inputSchema: given } = v
  if (typeof name !== "string" || !NAME.test(name)) return undefined
  if (!isObject(given) || given["type"] !== "object") return undefined
  const json = JSON.stringify(given)
  if (json.length > MAX_INPUTS || nestsDeeperThan(json, MAX_DEPTH) || pointsOutside(given)) return undefined
  if (mirrored(given) === undefined) return undefined
  const annotations = v["annotations"]
  const title = string(v["title"]) || (isObject(annotations) ? string(annotations["title"]) : "")
  return {
    name,
    title: plainLine(title, 80),
    description: start(visible(string(v["description"])).trim(), MAX_DESCRIPTION),
    inputs: cleaned(given) as Record<string, unknown>,
    marked: markOf(annotations)
  }
}

/** Stands for everything a person sees of a tool, whatever order the server wrote it in. */
export const digest = (d: Definition): string => createHash("sha256").update(marshalSorted(d)).digest("base64url")
