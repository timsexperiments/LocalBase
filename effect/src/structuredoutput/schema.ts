// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Structured output (response_format json_schema), ported from
 * internal/structuredoutput without a JSON Schema library. A schema is
 * accepted only inside the subset llama-server's grammar converter handles, so
 * the validator below only needs that subset. ajv's strict-mode compile errors
 * (unknown keywords, malformed keyword values, missing types, undefined
 * required properties, unresolved references) are reproduced as
 * invalid_json_schema; subset violations are unsupported_json_schema.
 */
import { Data, Result } from "effect"
import { decodeAnswer, get, has, type JsonObject, marshalledLength, number, sortedKeys, wellFormed } from "./json.ts"
import { goRegexpCompiles } from "./re2syntax.ts"
import { compareBytes } from "../shared/order.ts"
import { isObject } from "../shared/guards.ts"

export type { JsonObject } from "./json.ts"

export const MAX_SCHEMA_DEPTH = 10
export const MAX_SCHEMA_PROPERTIES = 5000
export const MAX_SCHEMA_OBJECT_PROPS = 1000
export const MAX_SCHEMA_BYTES = 256 * 1024
export const MAX_SCHEMA_REFERENCES = 1000
export const MAX_NATIVE_REPETITION = 10000
export const MAX_SCHEMA_ALTERNATIVES = 1024
export const MAX_VALIDATION_DEPTH = 1000
export const MAX_VALIDATION_STEPS = 2_000_000
const DRAFT7_URI = "http://json-schema.org/draft-07/schema#"

export type RejectionCode = "invalid_json_schema" | "unsupported_json_schema"

/** Why a schema was refused; the gateway answers 400 with this code and message. */
export class StructuredOutputRejection extends Data.TaggedError("StructuredOutputRejection")<{
  readonly code: RejectionCode
  readonly message: string
}> {}

const unsupported = (message: string) =>
  Result.fail(new StructuredOutputRejection({ code: "unsupported_json_schema", message }))

const ANNOTATION_KEYWORDS = new Set(["$comment", "$schema", "description", "title"])
// prettier-ignore
const SUPPORTED_KEYWORDS = new Set([
  "$defs", "$ref", "additionalProperties", "anyOf", "const", "definitions", "enum", "exclusiveMaximum",
  "exclusiveMinimum", "format", "items", "maxItems", "maxLength", "maximum", "minItems", "minLength", "minimum",
  "properties", "required", "type"
])
const SUPPORTED_REF = /^#\/(?:\$defs|definitions)\/[A-Za-z0-9_-]+$/

const asObject = (v: unknown): JsonObject | undefined => (isObject(v) ? v : undefined)

/**
 * The root schema to validate completed responses against, `undefined` when
 * the request has no json_schema format, or a rejection.
 */
export const prepare = (responseFormat: unknown): Result.Result<JsonObject | undefined, StructuredOutputRejection> => {
  const rf = asObject(responseFormat)
  if (rf === undefined || get(rf, "type") !== "json_schema") return Result.succeed(undefined)
  const raw = get(asObject(get(rf, "json_schema")), "schema")
  if (!isObject(raw)) return unsupported("Structured output schema root must be an object type.")
  if (marshalledLength(raw, MAX_SCHEMA_BYTES) > MAX_SCHEMA_BYTES) {
    return unsupported("Structured output schema exceeds LocalBase's 256 KiB compile limit.")
  }
  const schema = wellFormed(raw) as JsonObject // wellFormed keeps the shape: an object stays an object
  const budget = precompileBudgetIssue(schema)
  if (budget !== "") return unsupported(budget)
  if (has(schema, "$schema") && get(schema, "$schema") !== DRAFT7_URI) {
    return unsupported("Structured output schemas must use JSON Schema draft 7.")
  }
  if (!strictCompile(schema)) {
    return Result.fail(
      new StructuredOutputRejection({
        code: "invalid_json_schema",
        message: "Structured output schema is not valid JSON Schema draft 7."
      })
    )
  }
  const native = inspectNative(schema)
  if (native !== "") return unsupported(native)
  const alternatives = alternativesIssue(schema)
  if (alternatives !== "") return unsupported(alternatives)
  if (get(schema, "type") !== "object") return unsupported("Structured output schema root must be an object type.")
  return Result.succeed(schema)
}

/** The subschemas the subset can nest, or undefined when a container is malformed. */
const childSchemas = (s: JsonObject): Array<JsonObject> | undefined => {
  const out: Array<JsonObject> = []
  for (const key of ["properties", "$defs", "definitions"]) {
    if (!has(s, key)) continue
    const m = asObject(get(s, key))
    if (m === undefined || has(m, "$ref")) return undefined // b10419 mistakes entries named "$ref" for references
    for (const k of sortedKeys(m)) {
      const child = asObject(m[k])
      if (child === undefined) return undefined
      out.push(child)
    }
  }
  if (has(s, "items")) {
    const child = asObject(get(s, "items"))
    if (child === undefined) return undefined
    out.push(child)
  }
  if (has(s, "anyOf")) {
    const list = get(s, "anyOf")
    if (!Array.isArray(list)) return undefined
    for (const e of list) {
      const child = asObject(e)
      if (child === undefined) return undefined
      out.push(child)
    }
  }
  return out
}

const precompileBudgetIssue = (root: JsonObject): string => {
  let props = 0
  let refs = 0
  const pending: Array<readonly [JsonObject, number]> = [[root, 1]]
  for (let cur = pending.pop(); cur !== undefined; cur = pending.pop()) {
    const [s, depth] = cur
    if (depth > MAX_SCHEMA_DEPTH) return "Structured output schema exceeds OpenAI's nesting limit."
    const p = asObject(get(s, "properties"))
    if (p !== undefined) {
      const count = Object.keys(p).length
      if (count > MAX_SCHEMA_OBJECT_PROPS) {
        return "Structured output schema object exceeds LocalBase's 1,000-property compilation limit."
      }
      props += count
      if (props > MAX_SCHEMA_PROPERTIES) return "Structured output schema exceeds OpenAI's property limit."
    }
    if (has(s, "$ref")) {
      refs++
      if (refs > MAX_SCHEMA_REFERENCES) return "Structured output schema exceeds LocalBase's reference limit."
      const ref = get(s, "$ref")
      if (typeof ref === "string" && !SUPPORTED_REF.test(ref)) {
        return "Structured output schema references must target direct local definitions."
      }
    }
    const children = childSchemas(s)
    if (children === undefined) continue
    for (const c of children) pending.push([c, depth + 1])
  }
  return ""
}

/**
 * Refuses what a schema can make a check do without looking at any more of
 * the answer. A reference or an alternative consumes nothing, unlike a
 * property or an item, so references that come back to themselves can never
 * finish, and alternatives that multiply grow far faster than the schema that
 * writes them.
 */
const alternativesIssue = (root: JsonObject): string => {
  const finished = new Map<string, number>()
  const following = new Set<string>()
  const ways = (s: JsonObject): number | undefined => {
    const ref = get(s, "$ref")
    if (typeof ref === "string") {
      if (following.has(ref)) return undefined
      const done = finished.get(ref)
      if (done !== undefined) return done
      const target = schemaAt(root, ref)
      if (target === undefined) return 1
      following.add(ref)
      const n = ways(target)
      following.delete(ref)
      if (n === undefined) return undefined
      finished.set(ref, n)
      return n
    }
    const list = get(s, "anyOf")
    if (!Array.isArray(list)) return 1
    let total = 0
    for (const alt of list) {
      if (!isObject(alt)) continue
      const n = ways(alt)
      if (n === undefined) return undefined
      total = Math.min(total + n, MAX_SCHEMA_ALTERNATIVES + 1)
    }
    return total
  }
  const pending: Array<JsonObject> = [root]
  for (let cur = pending.pop(); cur !== undefined; cur = pending.pop()) {
    const n = ways(cur)
    if (n === undefined)
      return "Structured output schema references must not loop without consuming part of the answer."
    if (n > MAX_SCHEMA_ALTERNATIVES) return "Structured output schema has too many alternatives."
    const children = childSchemas(cur)
    if (children !== undefined) pending.push(...children)
  }
  return ""
}

/** What a direct local reference names, or undefined. */
const schemaAt = (root: JsonObject, ref: string): JsonObject | undefined => {
  const rest = ref.startsWith("#/") ? ref.slice(2) : ref
  const slash = rest.indexOf("/")
  if (slash < 0) return undefined
  return asObject(get(asObject(get(root, rest.slice(0, slash))), rest.slice(slash + 1)))
}

// --- ajv strict-mode compile emulation -----------------------------------------

const SIMPLE_TYPES = new Set(["array", "boolean", "integer", "null", "number", "object", "string"])
// prettier-ignore
const AJV_KEYWORDS = new Set([
  "$id", "$schema", "$ref", "$comment", "$defs", "definitions", "title", "description", "default", "examples",
  "readOnly", "writeOnly", "type", "enum", "const", "nullable", "multipleOf", "maximum", "exclusiveMaximum", "minimum",
  "exclusiveMinimum", "maxLength", "minLength", "pattern", "format", "items", "additionalItems", "maxItems", "minItems",
  "uniqueItems", "contains", "maxProperties", "minProperties", "required", "properties", "patternProperties",
  "additionalProperties", "dependencies", "propertyNames", "if", "then", "else", "allOf", "anyOf", "oneOf", "not",
  "contentMediaType", "contentEncoding"
])
// prettier-ignore
const KEYWORD_TYPES: ReadonlyMap<string, string> = new Map([
  ["multipleOf", "number"], ["maximum", "number"], ["exclusiveMaximum", "number"], ["minimum", "number"],
  ["exclusiveMinimum", "number"], ["maxLength", "string"], ["minLength", "string"], ["pattern", "string"],
  ["format", "string"], ["items", "array"], ["additionalItems", "array"], ["maxItems", "array"], ["minItems", "array"],
  ["uniqueItems", "array"], ["contains", "array"], ["maxProperties", "object"], ["minProperties", "object"],
  ["required", "object"], ["properties", "object"], ["patternProperties", "object"], ["additionalProperties", "object"],
  ["dependencies", "object"], ["propertyNames", "object"]
])
const NON_NEG_INT_KEYS = new Set(["maxLength", "minLength", "maxItems", "minItems", "maxProperties", "minProperties"])
const NUMBER_KEYS = ["maximum", "exclusiveMaximum", "minimum", "exclusiveMinimum"]
const SCHEMA_KEYS = new Set([
  "additionalProperties",
  "additionalItems",
  "contains",
  "propertyNames",
  "not",
  "if",
  "then",
  "else"
])
const SCHEMA_MAP_KEYS = new Set(["properties", "patternProperties", "definitions", "$defs"])
const SCHEMA_ARR_KEYS = new Set(["allOf", "anyOf", "oneOf"])
// prettier-ignore
const STRING_KEYS = new Set([
  "format", "title", "description", "$comment", "$id", "$schema", "contentMediaType", "contentEncoding"
])

const isSchema = (v: unknown) => typeof v === "boolean" || isObject(v)

const schemaTypesOf = (s: JsonObject): Array<string> => {
  const t = get(s, "type")
  if (typeof t === "string") return [t]
  if (Array.isArray(t)) return t.filter((e): e is string => typeof e === "string")
  return []
}

const applicable = (types: ReadonlyArray<string>, kwType: string) =>
  types.includes(kwType) || (kwType === "number" && types.includes("integer"))

/** Whether one keyword's own value is well formed, as ajv (strict, allowUnionTypes) checks it. */
const keywordValid = (root: JsonObject, s: JsonObject, k: string, v: unknown): boolean => {
  if (!AJV_KEYWORDS.has(k)) return false
  if (k === "type") {
    if (typeof v === "string") return SIMPLE_TYPES.has(v)
    if (!Array.isArray(v)) return false
    const seen = new Set<string>()
    for (const e of v) {
      if (typeof e !== "string" || !SIMPLE_TYPES.has(e) || seen.has(e)) return false
      seen.add(e)
    }
    return true
  }
  if (k === "enum" || k === "examples") return Array.isArray(v)
  if (k === "multipleOf") {
    const f = number(v)
    return f !== undefined && f > 0
  }
  if (NUMBER_KEYS.includes(k)) return number(v) !== undefined
  if (NON_NEG_INT_KEYS.has(k)) {
    const f = number(v)
    return f !== undefined && f >= 0 && Number.isInteger(f)
  }
  if (k === "required") {
    if (!Array.isArray(v)) return false
    const seen = new Set<string>()
    const props = asObject(get(s, "properties"))
    for (const e of v) {
      if (typeof e !== "string" || seen.has(e)) return false
      seen.add(e)
      if (!has(props, e)) return false // strictRequired
    }
    return true
  }
  if (k === "uniqueItems" || k === "readOnly" || k === "writeOnly" || k === "nullable") return typeof v === "boolean"
  if (k === "$ref") return typeof v === "string" && resolvable(root, v)
  if (k === "pattern") return typeof v === "string" && goRegexpCompiles(v)
  if (STRING_KEYS.has(k)) return typeof v === "string"
  if (k === "items") return Array.isArray(v) ? v.every(isSchema) : isSchema(v)
  if (SCHEMA_KEYS.has(k)) return isSchema(v)
  if (SCHEMA_MAP_KEYS.has(k) || k === "dependencies") {
    if (!isObject(v)) return false
    return Object.values(v).every((e) => isSchema(e) || (k === "dependencies" && Array.isArray(e)))
  }
  if (SCHEMA_ARR_KEYS.has(k)) return Array.isArray(v) && v.length > 0 && v.every(isSchema)
  return true
}

/**
 * Whether ajv (strict, allowUnionTypes) compiles the schema. Each subschema
 * carries the data types known from its parent, as ajv threads them into
 * same-data subschemas (anyOf, allOf, not, if/then/else); data-changing
 * subschemas start without context. Every failure is the same error, so the
 * walk order does not matter and an explicit stack keeps deep schemas safe.
 */
const strictCompile = (root: JsonObject): boolean => {
  const pending: Array<readonly [JsonObject, ReadonlyArray<string>]> = [[root, []]]
  for (let cur = pending.pop(); cur !== undefined; cur = pending.pop()) {
    const [s, ctx] = cur
    for (const [k, v] of Object.entries(s)) if (!keywordValid(root, s, k, v)) return false
    // strictTypes: declared types must fit the context, and type-specific keywords need an applicable type.
    const types = schemaTypesOf(s)
    if (types.length > 0 && ctx.length > 0) {
      for (const t of types) if (!applicable(ctx, t) && !(t === "integer" && ctx.includes("number"))) return false
    }
    const known = types.length === 0 ? ctx : types
    for (const k of Object.keys(s)) {
      const kt = KEYWORD_TYPES.get(k)
      if (kt !== undefined && !applicable(known, kt)) return false
    }
    if (!has(s, "if") && (has(s, "then") || has(s, "else"))) return false
    const sub = (v: unknown, c: ReadonlyArray<string>) => {
      if (isObject(v)) pending.push([v, c])
    }
    for (const [k, v] of Object.entries(s)) {
      if (SCHEMA_MAP_KEYS.has(k) || k === "dependencies") {
        for (const e of Object.values(asObject(v) ?? {})) sub(e, [])
      } else if (k === "items") {
        if (Array.isArray(v)) for (const e of v) sub(e, [])
        else sub(v, [])
      } else if (k === "additionalProperties" || k === "additionalItems" || k === "contains" || k === "propertyNames") {
        sub(v, [])
      } else if (k === "not" || k === "if" || k === "then" || k === "else") {
        sub(v, known)
      } else if (SCHEMA_ARR_KEYS.has(k) && Array.isArray(v)) {
        for (const e of v) sub(e, known)
      }
    }
  }
  return true
}

/** Follows a local JSON pointer reference. */
const resolvable = (root: JsonObject, ref: string): boolean => {
  if (ref === "#") return true
  if (!ref.startsWith("#/")) return false
  let cur: unknown = root
  for (const raw of ref.slice(2).split("/")) {
    const part = raw.replaceAll("~1", "/").replaceAll("~0", "~")
    if (!isObject(cur) || !has(cur, part)) return false
    cur = cur[part]
  }
  return isSchema(cur)
}

// --- native subset ----------------------------------------------------------------

const hasValidationSiblings = (s: JsonObject, primary: string, allowType: boolean) =>
  Object.keys(s).some((k) => k !== primary && !(allowType && k === "type") && !ANNOTATION_KEYWORDS.has(k))

const hasOnlyType = (s: JsonObject, want: string) => {
  const nonNull = schemaTypesOf(s).filter((t) => t !== "null")
  return nonNull.length === 1 && nonNull[0] === want
}

const repetitionIssue = (s: JsonObject, minKey: string, maxKey: string): string => {
  const lo = number(get(s, minKey))
  const hi = number(get(s, maxKey))
  if ((lo !== undefined && lo > MAX_NATIVE_REPETITION) || (hi !== undefined && hi > MAX_NATIVE_REPETITION)) {
    return `Structured output schema ${minKey}/${maxKey} exceeds LocalBase's native repetition limit.`
  }
  if (lo !== undefined && hi !== undefined && lo > hi)
    return `Structured output schema ${minKey} cannot exceed ${maxKey}.`
  return ""
}

const safeInt = (f: number) => Number.isSafeInteger(f)

const literalsMatchType = (s: JsonObject) => {
  const e = get(s, "enum")
  const values = Array.isArray(e) ? e : [get(s, "const") ?? null]
  const types = schemaTypesOf(s)
  for (const v of values) {
    if (typeof v === "object" && v !== null) return false
    if (has(s, "type") && !matchesAnyType(v, types)) return false
  }
  return true
}

const inspectNative = (s: JsonObject): string => {
  for (const k of sortedKeys(s)) {
    if (!SUPPORTED_KEYWORDS.has(k) && !ANNOTATION_KEYWORDS.has(k)) {
      return `Structured output schema uses unsupported keyword '${k}'.`
    }
  }
  if (has(s, "$ref")) {
    const ref = get(s, "$ref")
    if (typeof ref !== "string" || !SUPPORTED_REF.test(ref)) {
      return "Structured output schema references must target direct local definitions."
    }
    if (hasValidationSiblings(s, "$ref", false)) return "Structured output schema reference siblings are unsupported."
    return ""
  }
  if (has(s, "anyOf") && hasValidationSiblings(s, "anyOf", false)) {
    return "Structured output schema anyOf siblings are unsupported."
  }
  const hasEnum = has(s, "enum")
  const hasConst = has(s, "const")
  if (hasEnum || hasConst) {
    if (hasEnum && hasConst) return "Structured output schema cannot combine enum and const."
    const primary = hasEnum ? "enum" : "const"
    if (hasValidationSiblings(s, primary, true)) {
      return `Structured output schema ${primary} cannot be combined with other constraints.`
    }
    if (!literalsMatchType(s)) {
      return `Structured output schema ${primary} values must be scalar and satisfy the declared type.`
    }
  }
  if (has(s, "format")) return "Structured output schema formats are unsupported by the managed runtime contract."
  const any = (...keys: ReadonlyArray<string>) => keys.some((k) => has(s, k))
  if (any("properties", "required", "additionalProperties") && !hasOnlyType(s, "object")) {
    return "Structured output object constraints require an object or nullable object type."
  }
  if (any("items", "minItems", "maxItems") && !hasOnlyType(s, "array")) {
    return "Structured output array constraints require an array or nullable array type."
  }
  if (schemaTypesOf(s).includes("array") && !isObject(get(s, "items"))) {
    return "Structured output arrays require an object-valued items schema."
  }
  const items = repetitionIssue(s, "minItems", "maxItems")
  if (items !== "") return items
  if (any("minLength", "maxLength") && !hasOnlyType(s, "string")) {
    return "Structured output string lengths require a string or nullable string type."
  }
  if (any("minLength")) return "Structured output schema minLength is unsupported by the managed runtime contract."
  const lengths = repetitionIssue(s, "minLength", "maxLength")
  if (lengths !== "") return lengths
  if (any("minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum")) {
    if (!hasOnlyType(s, "integer")) return "The managed runtime supports numeric bounds only for integer schemas."
    for (const k of NUMBER_KEYS) {
      const f = number(get(s, k))
      if (f !== undefined && !safeInt(f)) return "Structured output integer bounds must be safe integers."
    }
    if ((any("minimum") && any("exclusiveMinimum")) || (any("maximum") && any("exclusiveMaximum"))) {
      return "Structured output integer bounds cannot combine inclusive and exclusive limits on the same side."
    }
    let lo = number(get(s, "minimum"))
    if (lo === undefined) {
      const f = number(get(s, "exclusiveMinimum"))
      if (f !== undefined) lo = f + 1
    }
    let hi = number(get(s, "maximum"))
    if (hi === undefined) {
      const f = number(get(s, "exclusiveMaximum"))
      if (f !== undefined) hi = f - 1
    }
    if ((lo !== undefined && !safeInt(lo)) || (hi !== undefined && !safeInt(hi))) {
      return "Structured output exclusive integer bounds must remain within the safe integer range."
    }
    if (lo !== undefined && hi !== undefined && lo > hi) {
      return "Structured output integer bounds must contain at least one value."
    }
  }
  if (schemaTypesOf(s).includes("object")) {
    const props = asObject(get(s, "properties"))
    if (props === undefined || get(s, "additionalProperties") !== false) {
      return "Structured output objects require properties and additionalProperties: false."
    }
    const req = get(s, "required")
    const names = Object.keys(props)
    if (!Array.isArray(req) || req.length !== names.length || !names.every((name) => req.includes(name))) {
      return "Structured output objects must require every declared property."
    }
  }
  const children = childSchemas(s)
  if (children === undefined) return "The managed runtime requires object-valued subschemas."
  for (const c of children) {
    const msg = inspectNative(c)
    if (msg !== "") return msg
  }
  return ""
}

// --- validation of completed responses -------------------------------------------

const matchesType = (v: unknown, t: string): boolean => {
  switch (t) {
    case "null":
      return v === null
    case "boolean":
      return typeof v === "boolean"
    case "string":
      return typeof v === "string"
    case "number":
      return number(v) !== undefined
    case "integer": {
      const f = number(v)
      return f !== undefined && Number.isInteger(f)
    }
    case "array":
      return Array.isArray(v)
    case "object":
      return isObject(v)
  }
  return false
}

const matchesAnyType = (v: unknown, types: ReadonlyArray<string>) => types.some((t) => matchesType(v, t))

/** Equality of two decoded values as their JSON encodings (numbers by value). */
const jsonEqual = (a: unknown, b: unknown): boolean => {
  const fa = number(a)
  const fb = number(b)
  if (fa !== undefined || fb !== undefined) return fa !== undefined && fb !== undefined && fa === fb
  if (typeof a === "number" || typeof b === "number") return a === b // out-of-range numbers
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((x, i) => jsonEqual(x, b[i]))
  }
  if (isObject(a)) {
    if (!isObject(b)) return false
    const ka = Object.keys(a).sort(compareBytes)
    const kb = Object.keys(b).sort(compareBytes)
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && jsonEqual(a[k], b[k]))
  }
  return a === b
}

const codePointCount = (s: string) => {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1)
      if (d >= 0xdc00 && d <= 0xdfff) i++
    }
    n++
  }
  return n
}

class SchemaCheck {
  steps = 0
  constructor(readonly root: JsonObject) {}

  valid(s: JsonObject, v: unknown, depth: number): boolean {
    this.steps++
    if (this.steps > MAX_VALIDATION_STEPS || depth > MAX_VALIDATION_DEPTH) return false
    const ref = get(s, "$ref")
    if (typeof ref === "string") {
      const target = schemaAt(this.root, ref)
      return target !== undefined && this.valid(target, v, depth + 1)
    }
    const anyOf = get(s, "anyOf")
    if (Array.isArray(anyOf)) {
      for (const alt of anyOf) if (isObject(alt) && this.valid(alt, v, depth + 1)) return true
      return false
    }
    if (has(s, "type") && !matchesAnyType(v, schemaTypesOf(s))) return false
    if (has(s, "const") && !jsonEqual(get(s, "const"), v)) return false
    const e = get(s, "enum")
    if (Array.isArray(e) && !e.some((x) => jsonEqual(x, v))) return false
    if (Array.isArray(v)) {
      const lo = number(get(s, "minItems"))
      if (lo !== undefined && v.length < lo) return false
      const hi = number(get(s, "maxItems"))
      if (hi !== undefined && v.length > hi) return false
      const items = asObject(get(s, "items"))
      if (items !== undefined) for (const x of v) if (!this.valid(items, x, depth + 1)) return false
    } else if (isObject(v)) {
      const props = asObject(get(s, "properties"))
      const req = get(s, "required")
      if (Array.isArray(req)) {
        for (const r of req) if (typeof r !== "string" || !has(v, r)) return false
      }
      for (const [k, x] of Object.entries(v)) {
        const p = asObject(get(props, k))
        if (p === undefined) {
          if (get(s, "additionalProperties") === false) return false
          continue
        }
        if (!this.valid(p, x, depth + 1)) return false
      }
    } else if (typeof v === "string") {
      const hi = number(get(s, "maxLength"))
      if (hi !== undefined && codePointCount(v) > hi) return false
    } else {
      const f = number(v)
      if (f !== undefined) {
        const min = number(get(s, "minimum"))
        if (min !== undefined && f < min) return false
        const max = number(get(s, "maximum"))
        if (max !== undefined && f > max) return false
        const xmin = number(get(s, "exclusiveMinimum"))
        if (xmin !== undefined && f <= xmin) return false
        const xmax = number(get(s, "exclusiveMaximum"))
        if (xmax !== undefined && f >= xmax) return false
      }
    }
    return true
  }
}

/**
 * Checks a value against an accepted schema (the native subset). An answer
 * that can't be checked within the limits counts as not matching.
 */
export const validateSchema = (root: JsonObject, s: JsonObject, v: unknown): boolean =>
  new SchemaCheck(root).valid(s, v, 0)

export type Outcome = "passed" | "failed" | "skipped"

/**
 * Validates a completed chat response against a prepared schema. Refusals,
 * tool calls, truncation and unfinished choices are not checked ("skipped"
 * when nothing was).
 */
export const outcome = (resp: JsonObject, schema: JsonObject): Outcome => {
  const choices = get(resp, "choices")
  let validated = false
  for (const c of Array.isArray(choices) ? choices : []) {
    const msg = asObject(get(asObject(c), "message"))
    if (msg === undefined) return "failed"
    if (has(msg, "refusal") && get(msg, "refusal") !== null) continue
    const calls = get(msg, "tool_calls")
    if (Array.isArray(calls) && calls.length > 0) continue
    if (get(asObject(c), "finish_reason") !== "stop") continue
    const content = get(msg, "content")
    if (typeof content !== "string") return "failed"
    const decoded = decodeAnswer(content)
    if (!decoded.ok || !validateSchema(schema, schema, decoded.value)) return "failed"
    validated = true
  }
  return validated ? "passed" : "skipped"
}
