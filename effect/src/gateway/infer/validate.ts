// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Request validation for the JSON inference routes (internal/gateway/infer/validate.go). These port
 * the TS Zod schemas: the same fields are checked with the same bounds, and failures produce
 * `400 validation_failed` with "Validation failed: path: message".
 */
import * as ApiError from "../httpx/errors.ts"
import { typeName } from "../httpx/json.ts"
import { trimWhitespace } from "../../obs/otlpconfig.ts"

/** Go's strings.TrimSpace (Unicode White_Space: U+0085 yes, U+FEFF no, unlike String.prototype.trim). */
export { trimWhitespace }

/**
 * How many problems one answer lists. It is part of the API's stated behaviour: an answer past it
 * ends with ", and more".
 */
export const MAX_VALIDATION_ISSUES = 100
/** How many bytes of a caller's own key go into an answer. */
export const MAX_PATH_KEY = 64
/** How many unrecognized keys one issue names. */
export const MAX_LISTED_KEYS = 20

/** Go rejects a chat request with no messages (DESIGN §13.6 item 8). */
export const EMPTY_MESSAGES = "Too small: expected array to have >=1 items"

export type Obj = Record<string, unknown>

export interface Issue {
  readonly path: string
  readonly msg: string
}

export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v)

/** Own-property presence, as a Go map lookup reads it. */
export const has = (o: Obj, k: string): boolean => Object.hasOwn(o, k)

/** An own property's value (undefined when absent). */
export const get = (o: Obj | undefined, k: string): unknown =>
  o !== undefined && Object.hasOwn(o, k) ? o[k] : undefined

export const isString = (v: unknown): v is string => typeof v === "string"

export const nonEmptyString = (v: unknown): boolean => typeof v === "string" && v !== ""

/** number(v): a JSON number (NaN included, as a form field can produce one). */
export const number = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined)

/** strconv.FormatFloat(f, 'f', -1, 64). */
export const trimFloat = (f: number): string => {
  if (Number.isNaN(f)) return "NaN"
  if (!Number.isFinite(f)) return f > 0 ? "+Inf" : "-Inf"
  if (Number.isInteger(f) && Math.abs(f) >= 1e21) return BigInt(f).toString()
  const s = String(f)
  if (!s.includes("e")) return s
  // Small numbers: expand the exponent.
  const [mant = "", exp = "0"] = s.split("e")
  const e = Number(exp)
  const neg = mant.startsWith("-")
  const digits = mant.replace("-", "").replace(".", "")
  const point = mant.replace("-", "").indexOf(".")
  const intLen = (point < 0 ? mant.replace("-", "").length : point) + e
  const out = intLen <= 0 ? "0." + "0".repeat(-intLen) + digits : digits.slice(0, intLen) + "." + digits.slice(intLen)
  return (neg ? "-" : "") + out
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** shortKey keeps a caller's own key short enough to repeat, cut between characters. */
export const shortKey = (k: string): string => {
  const b = encoder.encode(k)
  if (b.length <= MAX_PATH_KEY) return k
  let cut = MAX_PATH_KEY
  while (cut > 0 && ((b[cut] ?? 0) & 0xc0) === 0x80) cut--
  return decoder.decode(b.subarray(0, cut)) + "..."
}

export const join = (path: string, key: string | number): string => {
  const k = shortKey(String(key))
  return path === "" ? k : `${path}.${k}`
}

export const expected = (want: string, v: unknown, present: boolean): string =>
  `Invalid input: expected ${want}, received ${present ? typeName(v) : "undefined"}`

/** Sorts as Go's sort.Strings: by UTF-8 bytes. */
export const byteSort = (list: Array<string>): Array<string> =>
  list.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))

/** isDataURL: a value that carries its content as a data: URL (any scheme case). */
export const isDataURL = (v: string): boolean => v.length >= 5 && v.slice(0, 5).toLowerCase() === "data:"

/**
 * holdsContent: a field that takes base64 or an id holds that, or a data: URL. An address needs a
 * character neither uses.
 */
export const holdsContent = (v: string): boolean => {
  if (isDataURL(v)) return true
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i)
    if (c > 0x7f) {
      // A non-ASCII rune: its UTF-8 bytes are none of the allowed ones.
      return false
    }
    const ok =
      (c >= 0x61 && c <= 0x7a) ||
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x30 && c <= 0x39) ||
      "+/=-_\r\n \t".includes(v[i] ?? "")
    if (!ok) return false
  }
  return true
}

export class Checker {
  readonly issues: Array<Issue> = []
  /** There were more problems than are listed. */
  more = false
  /** The first content part that names an address (see remoteMedia). */
  remote: Issue | undefined = undefined

  fail(path: string, msg: string): void {
    if (this.issues.length >= MAX_VALIDATION_ISSUES) {
      this.more = true
      return
    }
    this.issues.push({ path, msg })
  }

  /**
   * Refuses a content part that names an address instead of carrying its content: a backend may
   * fetch what it is given, so an address stops here with a code of its own.
   */
  remoteMedia(path: string, msg: string): void {
    this.fail(path, msg)
    if (this.remote === undefined) this.remote = { path, msg }
  }

  ok(): boolean {
    return this.issues.length === 0
  }

  /** The validation failure: the param is response_format when an issue is under it. */
  error(): ApiError.ApiError {
    if (this.remote !== undefined) {
      return new ApiError.ApiError({
        status: 400,
        type: "invalid_request_error",
        code: "remote_media_not_allowed",
        message: this.remote.msg,
        param: this.remote.path
      })
    }
    let param: string | undefined
    for (const is of this.issues) {
      if (is.path === "response_format" || is.path.startsWith("response_format.")) param = "response_format"
      if (is.path === "messages" && is.msg === EMPTY_MESSAGES && param === undefined) param = "messages"
    }
    return ApiError.badRequest(this.message(), param)
  }

  /** "Validation failed: path: msg, ..." with ", and more" past the limit. */
  message(): string {
    return (
      "Validation failed: " + this.issues.map((i) => `${i.path}: ${i.msg}`).join(", ") + (this.more ? ", and more" : "")
    )
  }

  /** An optional number field against inclusive bounds; NaN bounds are open. */
  optNumber(obj: Obj, path: string, key: string, lo: number, hi: number, loExclusive: boolean): void {
    if (!has(obj, key)) return
    const v = obj[key]
    const f = number(v)
    const p = join(path, key)
    if (f === undefined) return this.fail(p, expected("number", v, true))
    if (Number.isNaN(f)) return this.fail(p, "Invalid input: expected number, received NaN")
    if (!Number.isNaN(lo) && (f < lo || (loExclusive && f === lo))) {
      this.fail(p, `Too small: expected number to be ${loExclusive ? ">" : ">="}${trimFloat(lo)}`)
    }
    if (!Number.isNaN(hi) && f > hi) this.fail(p, `Too big: expected number to be <=${trimFloat(hi)}`)
  }

  optString(obj: Obj, path: string, key: string): void {
    if (has(obj, key) && typeof obj[key] !== "string") this.fail(join(path, key), expected("string", obj[key], true))
  }

  optBool(obj: Obj, path: string, key: string): void {
    if (has(obj, key) && typeof obj[key] !== "boolean") this.fail(join(path, key), expected("boolean", obj[key], true))
  }

  /** Keys outside allowed, as Zod's .strict() reports them. */
  strict(obj: Obj, path: string, ...allowed: ReadonlyArray<string>): void {
    let extra: Array<string> = []
    for (const k of Object.keys(obj)) if (!allowed.includes(k)) extra.push(`"${shortKey(k)}"`)
    if (extra.length === 0) return
    byteSort(extra)
    const key = extra.length > 1 ? "keys" : "key"
    let more = ""
    if (extra.length > MAX_LISTED_KEYS) {
      extra = extra.slice(0, MAX_LISTED_KEYS)
      more = ", and more"
    }
    this.fail(path, `Unrecognized ${key}: ${extra.join(", ")}${more}`)
  }

  /** The shared `model` rule: a string that is not blank. */
  modelID(obj: Obj): string {
    const v = get(obj, "model")
    if (typeof v !== "string") {
      this.fail("model", expected("string", v, has(obj, "model")))
      return ""
    }
    if (trimWhitespace(v) === "") this.fail("model", "model must not be empty")
    return v
  }

  /** z.enum(options).optional(). */
  optEnum(obj: Obj, key: string, ...options: ReadonlyArray<string>): void {
    if (!has(obj, key)) return
    const v = obj[key]
    if (typeof v !== "string" || !options.includes(v)) {
      this.fail(key, "Invalid option: expected one of " + options.map((o) => JSON.stringify(o)).join("|"))
    }
  }

  /** z.number().int().min(lo).max(hi).optional(). */
  optInt(obj: Obj, key: string, lo: number, hi: number): void {
    if (!has(obj, key)) return
    const v = obj[key]
    const f = number(v)
    if (f === undefined) return this.fail(key, expected("number", v, true))
    if (Number.isNaN(f)) return this.fail(key, "Invalid input: expected number, received NaN")
    // Zod's int check aborts the remaining checks.
    if (f !== Math.trunc(f)) return this.fail(key, "Invalid input: expected int, received number")
    if (f < lo) this.fail(key, "Too small: expected number to be >=" + trimFloat(lo))
    if (f > hi) this.fail(key, "Too big: expected number to be <=" + trimFloat(hi))
  }
}

// --- chat completions --------------------------------------------------------------------------

const SCHEMA_NAME = /^[A-Za-z0-9_-]+$/

const runeCount = (s: string): number => {
  let n = 0
  for (const _ of s) n++
  return n
}

export const validateChat = (req: Obj): Checker => {
  const c = new Checker()
  c.modelID(req)
  const msgs = get(req, "messages")
  if (!Array.isArray(msgs)) {
    c.fail("messages", expected("array", msgs, has(req, "messages")))
  } else {
    if (msgs.length === 0) c.fail("messages", EMPTY_MESSAGES)
    msgs.forEach((m, i) => chatMessage(c, m, join("messages", i)))
  }
  c.optNumber(req, "", "temperature", 0, 2, false)
  c.optNumber(req, "", "top_p", 0, 1, false)
  c.optNumber(req, "", "n", 1, NaN, false)
  c.optBool(req, "", "stream")
  const stop = get(req, "stop")
  if (has(req, "stop") && stop !== null) {
    if (Array.isArray(stop)) {
      stop.forEach((e, i) => {
        if (typeof e !== "string") c.fail(join("stop", i), expected("string", e, true))
      })
    } else if (typeof stop !== "string") c.fail("stop", "Invalid input")
  }
  c.optNumber(req, "", "max_tokens", 0, NaN, true)
  c.optNumber(req, "", "max_completion_tokens", 0, NaN, true)
  c.optNumber(req, "", "presence_penalty", -2, 2, false)
  c.optNumber(req, "", "frequency_penalty", -2, 2, false)
  const bias = get(req, "logit_bias")
  if (has(req, "logit_bias") && bias !== null) {
    if (isObj(bias)) {
      for (const [k, e] of Object.entries(bias)) {
        if (number(e) === undefined) c.fail(join("logit_bias", k), expected("number", e, true))
      }
    } else c.fail("logit_bias", expected("record", bias, true))
  }
  c.optString(req, "", "user")
  if (has(req, "response_format")) responseFormat(c, req["response_format"])
  const toolNames: Array<string> = []
  if (has(req, "tools")) {
    const tools = req["tools"]
    if (Array.isArray(tools)) tools.forEach((t, i) => toolNames.push(functionTool(c, t, join("tools", i))))
    else c.fail("tools", expected("array", tools, true))
  }
  if (has(req, "tool_choice")) {
    const tc = req["tool_choice"]
    if (typeof tc === "string") {
      if (tc !== "none" && tc !== "auto" && tc !== "required") c.fail("tool_choice", "Invalid input")
    } else if (isObj(tc)) {
      c.strict(tc, "tool_choice", "type", "function")
      if (get(tc, "type") !== "function") c.fail("tool_choice.type", `Invalid input: expected "function"`)
      const fn = get(tc, "function")
      if (!isObj(fn)) {
        c.fail("tool_choice.function", expected("object", fn, true))
      } else {
        c.strict(fn, "tool_choice.function", "name")
        const name = get(fn, "name")
        if (!nonEmptyString(name)) {
          c.fail("tool_choice.function.name", "Too small: expected string to have >=1 characters")
        } else if (c.ok()) {
          const matches = toolNames.filter((n) => n === name).length
          if (matches !== 1) {
            c.fail(
              "tool_choice.function.name",
              "tool_choice.function.name must name exactly one declared function tool."
            )
          }
        }
      }
    } else c.fail("tool_choice", "Invalid input")
  }
  return c
}

const chatMessage = (c: Checker, m: unknown, path: string): void => {
  if (!isObj(m)) return c.fail(path, expected("object", m, true))
  const content = get(m, "content")
  const contentPath = join(path, "content")
  switch (get(m, "role")) {
    case "system":
    case "developer":
      if (Array.isArray(content)) {
        if (content.length === 0) c.fail(contentPath, "Too small: expected array to have >=1 items")
        content.forEach((p, i) => textPart(c, p, join(contentPath, i)))
      } else if (typeof content !== "string") c.fail(contentPath, "Invalid input")
      c.optString(m, path, "name")
      return
    case "user":
      if (Array.isArray(content)) content.forEach((p, i) => userPart(c, p, join(contentPath, i)))
      else if (typeof content !== "string") c.fail(contentPath, "Invalid input")
      c.optString(m, path, "name")
      return
    case "assistant": {
      if (has(m, "content") && content !== null) {
        if (Array.isArray(content)) {
          content.forEach((p, i) => {
            const pp = join(contentPath, i)
            if (isObj(p) && get(p, "type") === "refusal") {
              if (typeof get(p, "refusal") !== "string")
                c.fail(join(pp, "refusal"), expected("string", get(p, "refusal"), true))
            } else textPart(c, p, pp)
          })
        } else if (typeof content !== "string") c.fail(contentPath, "Invalid input")
      }
      c.optString(m, path, "name")
      let calls = 0
      if (has(m, "tool_calls")) {
        const list = m["tool_calls"]
        if (Array.isArray(list)) {
          calls = list.length
          list.forEach((tc, i) => toolCall(c, tc, join(join(path, "tool_calls"), i)))
        } else c.fail(join(path, "tool_calls"), expected("array", list, true))
      }
      for (const k of ["refusal", "reasoning", "reasoning_content"]) {
        const v = get(m, k)
        if (has(m, k) && v !== null && typeof v !== "string") c.fail(join(path, k), expected("string", v, true))
      }
      if (has(m, "function_call")) {
        c.fail(join(path, "function_call"), "Invalid input: expected never, received " + typeName(m["function_call"]))
      }
      const absent = (k: string) => get(m, k) === undefined || get(m, k) === null
      if (absent("content") && calls === 0 && absent("refusal") && absent("reasoning") && absent("reasoning_content")) {
        c.fail(path, "assistant messages require content, reasoning, tool_calls, or refusal")
      }
      return
    }
    case "tool":
      if (Array.isArray(content)) content.forEach((p, i) => textPart(c, p, join(contentPath, i)))
      else if (typeof content !== "string") c.fail(contentPath, "Invalid input")
      if (!nonEmptyString(get(m, "tool_call_id"))) {
        c.fail(join(path, "tool_call_id"), "Too small: expected string to have >=1 characters")
      }
      return
    default:
      c.fail(join(path, "role"), `Invalid input: expected "system" | "developer" | "user" | "assistant" | "tool"`)
  }
}

const textPart = (c: Checker, p: unknown, path: string): void => {
  if (!isObj(p)) return c.fail(path, expected("object", p, true))
  if (get(p, "type") !== "text") c.fail(join(path, "type"), `Invalid input: expected "text"`)
  if (typeof get(p, "text") !== "string") c.fail(join(path, "text"), expected("string", get(p, "text"), true))
}

const userPart = (c: Checker, p: unknown, path: string): void => {
  if (!isObj(p)) return c.fail(path, "Invalid input")
  switch (get(p, "type")) {
    case "text":
      return textPart(c, p, path)
    case "image_url": {
      const img = get(p, "image_url")
      if (!isObj(img) || !nonEmptyString(get(img, "url"))) return c.fail(join(path, "image_url"), "Invalid input")
      const url = get(img, "url") as string // a nonempty string, checked above
      if (!isDataURL(url)) {
        c.remoteMedia(
          join(path, "image_url.url"),
          "This gateway does not fetch images from web addresses; send the image itself as a data: URL."
        )
      }
      const d = get(img, "detail")
      if (has(img, "detail") && d !== "auto" && d !== "low" && d !== "high") {
        c.fail(join(path, "image_url.detail"), `Invalid option: expected one of "auto"|"low"|"high"`)
      }
      return
    }
    case "input_audio": {
      const a = get(p, "input_audio")
      const ao = isObj(a) ? a : undefined
      if (
        ao === undefined ||
        !nonEmptyString(get(ao, "data")) ||
        (get(ao, "format") !== "wav" && get(ao, "format") !== "mp3")
      ) {
        c.fail(join(path, "input_audio"), "Invalid input")
      }
      const data = get(ao, "data")
      if (!holdsContent(typeof data === "string" ? data : "")) {
        c.remoteMedia(
          join(path, "input_audio.data"),
          "This gateway does not fetch audio from web addresses; send the audio itself as base64."
        )
      }
      return
    }
    case "file": {
      const f = get(p, "file")
      const fo = isObj(f) ? f : undefined
      const n = fo === undefined ? 0 : Object.keys(fo).length
      const valid =
        fo !== undefined &&
        ((n === 1 && nonEmptyString(get(fo, "file_id"))) ||
          (n === 2 && nonEmptyString(get(fo, "filename")) && nonEmptyString(get(fo, "file_data"))))
      if (!valid) c.fail(join(path, "file"), "Invalid input")
      for (const field of ["file_id", "file_data"]) {
        const v = get(fo, field)
        if (!holdsContent(typeof v === "string" ? v : "")) {
          c.remoteMedia(
            join(path, "file." + field),
            "This gateway does not fetch files from web addresses; send the file itself as a data: URL."
          )
        }
      }
      return
    }
    default:
      c.fail(path, "Invalid input")
  }
}

const toolCall = (c: Checker, tc: unknown, path: string): void => {
  if (!isObj(tc)) return c.fail(path, expected("object", tc, true))
  if (!nonEmptyString(get(tc, "id"))) c.fail(join(path, "id"), "Too small: expected string to have >=1 characters")
  if (get(tc, "type") !== "function") c.fail(join(path, "type"), `Invalid input: expected "function"`)
  const fn = get(tc, "function")
  if (!isObj(fn)) return c.fail(join(path, "function"), expected("object", fn, true))
  if (!nonEmptyString(get(fn, "name"))) {
    c.fail(join(path, "function.name"), "Too small: expected string to have >=1 characters")
  }
  if (typeof get(fn, "arguments") !== "string") {
    c.fail(join(path, "function.arguments"), expected("string", get(fn, "arguments"), true))
  }
}

/** One tools[] entry; returns its name. */
const functionTool = (c: Checker, t: unknown, path: string): string => {
  if (!isObj(t)) {
    c.fail(path, expected("object", t, true))
    return ""
  }
  c.strict(t, path, "type", "function")
  if (get(t, "type") !== "function") c.fail(join(path, "type"), `Invalid input: expected "function"`)
  const fn = get(t, "function")
  if (!isObj(fn)) {
    c.fail(join(path, "function"), expected("object", fn, true))
    return ""
  }
  const fp = join(path, "function")
  c.strict(fn, fp, "name", "description", "parameters", "strict")
  const raw = get(fn, "name")
  const name = typeof raw === "string" ? raw : ""
  if (name === "") c.fail(join(fp, "name"), "Too small: expected string to have >=1 characters")
  c.optString(fn, fp, "description")
  if (has(fn, "parameters") && !isObj(fn["parameters"])) {
    c.fail(join(fp, "parameters"), expected("record", fn["parameters"], true))
  }
  c.optBool(fn, fp, "strict")
  return name
}

const responseFormat = (c: Checker, v: unknown): void => {
  if (!isObj(v)) return c.fail("response_format", expected("object", v, true))
  switch (get(v, "type")) {
    case "text":
    case "json_object":
      return c.strict(v, "response_format", "type")
    case "json_schema": {
      c.strict(v, "response_format", "type", "json_schema")
      const js = get(v, "json_schema")
      if (!isObj(js)) return c.fail("response_format.json_schema", expected("object", js, true))
      c.strict(js, "response_format.json_schema", "name", "description", "schema", "strict")
      const raw = get(js, "name")
      const name = typeof raw === "string" ? raw : ""
      if (name === "") c.fail("response_format.json_schema.name", "Too small: expected string to have >=1 characters")
      else if (runeCount(name) > 64) {
        c.fail("response_format.json_schema.name", "Too big: expected string to have <=64 characters")
      } else if (!SCHEMA_NAME.test(name)) {
        c.fail("response_format.json_schema.name", "Invalid string: must match pattern /^[A-Za-z0-9_-]+$/")
      }
      c.optString(js, "response_format.json_schema", "description")
      if (!isObj(get(js, "schema"))) {
        c.fail("response_format.json_schema.schema", expected("record", get(js, "schema"), true))
      }
      c.optBool(js, "response_format.json_schema", "strict")
      return
    }
    default:
      c.fail("response_format.type", `Invalid input: expected "text" | "json_object" | "json_schema"`)
  }
}

// --- embeddings and systemone -----------------------------------------------------------------

export const validateEmbeddings = (req: Obj): Checker => {
  const c = new Checker()
  c.modelID(req)
  const input = get(req, "input")
  if (Array.isArray(input)) {
    let allStr = true
    let allNum = true
    let allArr = true
    for (const e of input) {
      const s = typeof e === "string"
      const n = number(e) !== undefined
      const a = Array.isArray(e) && e.every((x) => number(x) !== undefined)
      allStr &&= s
      allNum &&= n
      allArr &&= a
    }
    if (!allStr && !allNum && !allArr) c.fail("input", "Invalid input")
  } else if (typeof input !== "string") c.fail("input", "Invalid input")
  if (has(req, "encoding_format") && req["encoding_format"] !== "float" && req["encoding_format"] !== "base64") {
    c.fail("encoding_format", `Invalid input: expected "float" or "base64"`)
  }
  if (has(req, "dimensions")) {
    const f = number(req["dimensions"])
    if (f === undefined || f !== Math.trunc(f) || !(f > 0))
      c.fail("dimensions", "Invalid input: expected a positive integer")
  }
  c.optString(req, "", "user")
  return c
}

const DECISION_FILE = /^data:(image|audio)\/[a-z0-9.+-]+;base64,/i

export const MAX_DECISION_CHOICE_OPTIONS = 255

export const validateDecision = (req: Obj): Checker => {
  const c = new Checker()
  c.strict(req, "", "model", "state", "files", "images", "questions")
  c.modelID(req)
  // TS declares state required but its schema accepts a missing one.
  if (has(req, "state")) {
    const v = req["state"]
    if (!(v === null || typeof v === "string" || typeof v === "object")) c.fail("state", "Invalid input")
  }
  for (const key of ["files", "images"]) {
    if (!has(req, key)) continue
    const list = req[key]
    if (!Array.isArray(list)) {
      c.fail(key, expected("array", list, true))
      continue
    }
    for (const [i, f] of list.entries()) {
      if (c.more) break
      if (!DECISION_FILE.test(typeof f === "string" ? f : "")) {
        c.fail(join(key, i), "Each file must be a base64 data URL (data:image/... or data:audio/...).")
      }
    }
  }
  const qs = get(req, "questions")
  if (!isObj(qs)) {
    c.fail("questions", expected("record", qs, has(req, "questions")))
    return c
  }
  if (Object.keys(qs).length === 0) c.fail("questions", "questions must contain at least one question.")
  for (const id of byteSort(Object.keys(qs))) {
    if (c.more) break // nothing past the limit is listed, so nothing is built for it
    const path = join("questions", id)
    const q = qs[id]
    if (!isObj(q)) {
      c.fail(path, expected("object", q, true))
      continue
    }
    if (has(q, "instructions")) {
      const v = q["instructions"]
      if (!(typeof v === "string" || (typeof v === "object" && v !== null)))
        c.fail(join(path, "instructions"), "Invalid input")
    }
    const critPath = join(path, "criteria")
    switch (get(q, "type")) {
      case "choice": {
        c.strict(q, path, "type", "instructions", "criteria")
        const crit = get(q, "criteria")
        if (!isObj(crit)) {
          c.fail(critPath, expected("record", crit, true))
          break
        }
        for (const [k, v] of Object.entries(crit)) {
          if (c.more) break
          if (k === "") c.fail(critPath, "Too small: expected string to have >=1 characters")
          if (typeof v !== "string" && v !== null) c.fail(join(critPath, k), expected("string", v, true))
        }
        const n = Object.keys(crit).length
        if (n < 2) c.fail(critPath, "A choice question needs at least 2 options.")
        if (n > MAX_DECISION_CHOICE_OPTIONS) {
          c.fail(critPath, `A choice question accepts at most ${MAX_DECISION_CHOICE_OPTIONS} options.`)
        }
        break
      }
      case "score": {
        c.strict(q, path, "type", "instructions", "criteria")
        const crit = get(q, "criteria")
        if (!Array.isArray(crit)) {
          c.fail(critPath, expected("array", crit, true))
          break
        }
        for (const [i, v] of crit.entries()) {
          if (c.more) break
          if (typeof v !== "string") c.fail(join(critPath, i), expected("string", v, true))
        }
        if (crit.length < 2) c.fail(critPath, "Too small: expected array to have >=2 items")
        if (crit.length > 10) c.fail(critPath, "Too big: expected array to have <=10 items")
        break
      }
      case "noul": {
        c.strict(q, path, "type", "instructions", "criteria")
        if (has(q, "criteria")) {
          const crit = q["criteria"]
          if (!isObj(crit)) {
            c.fail(critPath, expected("object", crit, true))
            break
          }
          c.strict(crit, critPath, "true", "false")
          c.optString(crit, critPath, "true")
          c.optString(crit, critPath, "false")
        }
        break
      }
      default:
        c.fail(join(path, "type"), `Invalid input: expected "choice" | "score" | "noul"`)
    }
  }
  return c
}

// --- images -------------------------------------------------------------------------------------

export const IMAGE_SIZES: ReadonlyArray<string> = [
  "256x256",
  "512x512",
  "1024x1024",
  "512x768",
  "768x512",
  "768x1024",
  "1024x768"
]
export const IMAGE_LORA_MAX_STRENGTH = 2
export const EXTRA_ARGS_MARKER = "sd_cpp_extra_args"

/** The refine that keeps callers from writing the tuning block. */
const noExtraArgs = (c: Checker, key: string, s: string): void => {
  if (s.toLowerCase().includes(EXTRA_ARGS_MARKER)) c.fail(key, `${key} must not contain sd_cpp_extra_args.`)
}

/** The imageTuningSchema fields in schema order. */
export const imageTuning = (c: Checker, obj: Obj, withStrength: boolean): void => {
  if (has(obj, "negative_prompt")) {
    const v = obj["negative_prompt"]
    if (typeof v !== "string") c.fail("negative_prompt", expected("string", v, true))
    else {
      if (v.length > 16_384) c.fail("negative_prompt", "Too big: expected string to have <=16384 characters")
      noExtraArgs(c, "negative_prompt", v)
    }
  }
  c.optInt(obj, "seed", 0, 2_147_483_647)
  c.optInt(obj, "steps", 1, 150)
  c.optNumber(obj, "", "cfg_scale", 0, 30, false)
  if (withStrength) c.optNumber(obj, "", "strength", 0, 1, false)
  c.optNumber(obj, "", "lora_strength", 0, IMAGE_LORA_MAX_STRENGTH, false)
}

export const validateImageGeneration = (req: Obj): Checker => {
  const c = new Checker()
  imageTuning(c, req, false)
  const prompt = get(req, "prompt")
  if (typeof prompt !== "string") c.fail("prompt", expected("string", prompt, has(req, "prompt")))
  else noExtraArgs(c, "prompt", prompt)
  if (has(req, "model")) c.modelID(req)
  c.optNumber(req, "", "n", 1, 10, false)
  c.optEnum(req, "quality", "standard", "hd")
  c.optEnum(req, "response_format", "url", "b64_json")
  c.optEnum(req, "size", ...IMAGE_SIZES)
  c.optEnum(req, "style", "vivid", "natural")
  c.optString(req, "", "user")
  return c
}
