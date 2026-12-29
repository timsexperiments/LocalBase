// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Limits on the JSON Schemas that llama-server turns into a grammar as they are: those of tools, and its own
 * `json_schema`. It works through them before it answers anyone, on a stack that a wide enough object
 * overflows. Only size, depth and count matter here. What a schema may say is up to the engine.
 */
import { isObject } from "../../shared/guards.ts"
import { type Checker, expected, get, has, type Obj } from "./validate.ts"

export const MAX_BYTES = 256 * 1024
export const MAX_DEPTH = 64
export const MAX_PROPERTIES = 500
/** The engine gives up on a longer chain of references. */
const MAX_REFS = 128

const list = (v: unknown): ReadonlyArray<unknown> => (Array.isArray(v) ? v : [])

/** What a reference names, found as the engine finds it: without decoding, and in arrays by number. */
const lookup = (root: unknown, ref: string): unknown => {
  let at = root
  for (const key of ref.split("/").slice(1)) {
    at = Array.isArray(at) ? at[Number.parseInt(key, 10)] : isObject(at) ? get(at, key) : undefined
  }
  return at
}

/** Counts the properties of the one object that the engine makes from the parts of an `allOf`. */
const joinedBy = (root: unknown) => {
  const counted = new Map<string, number>()
  const own = (schema: unknown): number => {
    let s = schema
    let first: string | undefined
    for (let i = 0; isObject(s) && typeof get(s, "$ref") === "string"; i++) {
      const ref = s["$ref"] as string
      first ??= ref
      const known = counted.get(ref)
      if (known !== undefined) return known
      if (i === MAX_REFS) return 0
      s = lookup(root, ref)
    }
    const properties = isObject(s) ? get(s, "properties") : undefined
    // A list of types makes the engine read the object once for each.
    const times = isObject(s) ? Math.max(1, list(get(s, "type")).length) : 1
    const count = isObject(properties) ? Object.keys(properties).length * times : 0
    if (first !== undefined) counted.set(first, count)
    return count
  }
  return (allOf: unknown): number => {
    let count = 0
    for (const part of list(allOf)) {
      count += own(part)
      if (!isObject(part)) continue
      for (const key of ["anyOf", "oneOf"]) for (const choice of list(get(part, key))) count += own(choice)
    }
    return count
  }
}

/** Why a schema is too deep or too wide, or "". It looks at every value, whatever keyword holds it. */
const shapeIssue = (root: unknown): string => {
  const joined = joinedBy(root)
  const pending: Array<readonly [value: unknown, depth: number]> = [[root, 1]]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [value, depth] = next
    if (typeof value !== "object" || value === null) continue
    if (depth > MAX_DEPTH) return `can be at most ${MAX_DEPTH} levels deep`
    if (isObject(value)) {
      const properties = get(value, "properties")
      const count = isObject(properties) ? Object.keys(properties).length : 0
      if (Math.max(count, joined(get(value, "allOf"))) > MAX_PROPERTIES) {
        return `can have at most ${MAX_PROPERTIES} properties in one object`
      }
    }
    for (const child of Object.values(value)) pending.push([child, depth + 1])
  }
  return ""
}

const bytesOf = (schema: unknown): number => Buffer.byteLength(JSON.stringify(schema))

/** Checks the schemas of a request's tools, which count together. The tools themselves are validated. */
export const checkToolSchemas = (c: Checker, req: Obj): void => {
  let bytes = 0
  for (const [i, tool] of list(get(req, "tools")).entries()) {
    const fn = isObject(tool) ? get(tool, "function") : undefined
    if (!isObject(fn) || !has(fn, "parameters")) continue
    const path = `tools.${i}.function.parameters`
    const name = JSON.stringify(get(fn, "name"))
    const shape = shapeIssue(fn["parameters"])
    if (shape !== "") {
      c.fail(path, `The schema of the tool ${name} ${shape}.`)
      continue
    }
    bytes += bytesOf(fn["parameters"])
    if (bytes > MAX_BYTES) {
      return c.fail(
        path,
        `The schemas of all tools can be at most 256 KiB together, and the tool ${name} goes over it.`
      )
    }
  }
}

/** Checks the engine's own `json_schema`. */
export const checkJsonSchema = (c: Checker, req: Obj): void => {
  const schema = get(req, "json_schema") ?? undefined // null is none to the engine
  if (schema === undefined) return
  if (!isObject(schema)) return c.fail("json_schema", expected("object", schema, true))
  const shape = shapeIssue(schema)
  if (shape !== "") return c.fail("json_schema", `A schema ${shape}.`)
  if (bytesOf(schema) > MAX_BYTES) c.fail("json_schema", "A schema can be at most 256 KiB.")
}
