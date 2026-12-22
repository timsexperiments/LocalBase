// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Contextual auto-escaping, the pages' defence against script injection. Before a template first
 * runs, its HTML is followed to find where each value lands, and the value gets that context's
 * escaper. Values are allowed in element text, quoted attribute values, URL attributes and as a
 * whole `<script>` body. Every other place, such as an unquoted attribute, a tag or attribute name,
 * inline script or CSS, or an event handler, is a template error.
 */
import { templateError, type Node, type Pipe } from "./parse.ts"

/** Script source the server vouches for: written verbatim as a `<script>` body. */
export class TrustedScript {
  constructor(readonly source: string) {}
}

// ---- escapers

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  "\0": "\uFFFD",
  '"': "&#34;",
  "&": "&amp;",
  "'": "&#39;",
  "+": "&#43;",
  "<": "&lt;",
  ">": "&gt;"
}

const text = (value: unknown): string => {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (value instanceof TrustedScript) return value.source
  throw templateError(`cannot print ${Array.isArray(value) ? "a list" : typeof value}`)
}

const escapeHTML = (value: unknown): string => text(value).replace(/[\0"&'+<>]/g, (c) => HTML_ENTITIES[c] as string)

/** A value for a script context: a JSON literal that can't close the element or start a comment. */
const escapeScript = (value: unknown): string => {
  if (value instanceof TrustedScript) return value.source
  const json = (JSON.stringify(value ?? null) ?? "null").replace(
    /[<>&\u2028\u2029]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")
  )
  // Spaces keep a bare literal from joining an adjacent identifier.
  return /^[\w$]|[\w$]$/.test(json) ? ` ${json} ` : json
}

const percent = (s: string, keep: RegExp): string => {
  let out = ""
  for (const byte of new TextEncoder().encode(s)) {
    const c = String.fromCharCode(byte)
    out += keep.test(c) ? c : "%" + byte.toString(16).padStart(2, "0")
  }
  return out
}

/** Encodes a query or fragment part: only unreserved characters stay. */
const encodeQueryValue = (value: unknown): string => percent(text(value), /[A-Za-z0-9\-._~]/)

/** Encodes what a URL may not hold, keeping its delimiters and existing escapes. */
const normalizeURL = (value: unknown): string =>
  percent(text(value), /[A-Za-z0-9\-._~!#$&*+,/:;=?@[\]%]/).replace(/%(?![0-9A-Fa-f]{2})/g, "%25")

const BLOCKED_URL = "#blocked-url"

/** The start of a URL: relative, http, https or mailto; any other scheme is replaced. */
const filterURL = (value: unknown): string => {
  const url = text(value)
  const scheme = /^([^/:]*):/.exec(url)?.[1]
  return scheme === undefined || /^(?:https?|mailto)$/i.test(scheme) ? normalizeURL(url) : BLOCKED_URL
}

// ---- contexts

interface Context {
  readonly state: "text" | "tag" | "attrName" | "beforeValue" | "value" | "rcdata" | "script"
  /** The element whose content or start tag this is, when it changes how content reads. */
  readonly element: "" | "script" | "textarea" | "title"
  readonly attribute: "plain" | "url" | "forbidden"
  readonly quote: "" | '"' | "'" | " "
  readonly url: "start" | "path" | "query" | "unknown"
}

const context = (over: Partial<Context> = {}): Context => ({
  state: "text",
  element: "",
  attribute: "plain",
  quote: "",
  url: "start",
  ...over
})

const URL_ATTRIBUTES = new Set(
  "action archive background cite classid codebase data formaction href icon longdesc manifest poster profile usemap xmlns".split(
    " "
  )
)

const attributeKind = (name: string): Context["attribute"] => {
  const plain = name.replace(/^data-/, "").replace(/^[^:]*:/, "")
  if (/^(?:data-)?hx-on/.test(name) || /^(?:on|style$|srcset$|srcdoc$)/.test(plain)) return "forbidden"
  return URL_ATTRIBUTES.has(plain) || /src|uri|url/.test(plain) || name.startsWith("xmlns:") ? "url" : "plain"
}

const contentContext = (element: Context["element"]): Context => {
  if (element === "") return context()
  return context({ state: element === "script" ? "script" : "rcdata", element })
}

const urlPart = (part: Context["url"], literal: string): Context["url"] => {
  if (/[?#]/.test(literal)) return "query"
  return part === "start" && /\S/.test(literal) ? "path" : part
}

/** Consumes some of `s` from context `c`: the next context and how much it took. */
const step = (c: Context, s: string): readonly [Context, number] => {
  switch (c.state) {
    case "text": {
      const tag = /<(\/?)([A-Za-z][A-Za-z0-9:-]*)|<!--/.exec(s)
      if (tag === null) {
        if (/<[!/]?$/.test(s)) throw templateError("a value or branch directly after <")
        return [c, s.length]
      }
      if (tag[0] === "<!--") throw templateError("HTML comments are not supported; use {{/* */}}")
      const name = (tag[2] as string).toLowerCase()
      const raw = name === "script" || name === "textarea" || name === "title"
      if (name === "style") throw templateError("<style> elements are not supported")
      return [context({ state: "tag", element: tag[1] === "" && raw ? name : "" }), tag.index + tag[0].length]
    }
    case "rcdata":
    case "script": {
      const end = new RegExp(`</${c.element}(?=[\\s/>])`, "i").exec(s)
      if (c.state === "script" && /\S/.test(s.slice(0, end?.index))) throw templateError("inline script code")
      return end === null ? [c, s.length] : [context(), end.index]
    }
    case "tag":
    case "attrName": {
      const space = /^\s+/.exec(s)
      if (space !== null) return [c, space[0].length]
      if (s.startsWith(">")) return [contentContext(c.element), 1]
      if (s.startsWith("/")) return [{ ...c, state: "tag" }, 1]
      if (s.startsWith("=") && c.state === "attrName") return [{ ...c, state: "beforeValue" }, 1]
      const name = /^[^\s=>/"'<]+/.exec(s)
      if (name === null) throw templateError(`unexpected ${JSON.stringify(s.slice(0, 16))} in a tag`)
      const attribute = attributeKind(name[0].toLowerCase())
      return [context({ state: "attrName", element: c.element, attribute }), name[0].length]
    }
    case "beforeValue": {
      const open = /^\s*(["']?)/.exec(s) as RegExpExecArray
      if (open[0].length === s.length && open[1] === "") return [c, s.length]
      const quote = open[1] === "" ? " " : (open[1] as Context["quote"])
      return [{ ...c, state: "value", quote }, open[0].length]
    }
    case "value": {
      const close = (c.quote === " " ? /[\s>]/ : new RegExp(c.quote)).exec(s)
      const literal = s.slice(0, close?.index)
      if (close === null) return [{ ...c, url: urlPart(c.url, literal) }, s.length]
      // An unquoted value's terminator belongs to the tag.
      const taken = close.index + (c.quote === " " ? 0 : 1)
      return [context({ state: "tag", element: c.element }), taken]
    }
  }
}

const follow = (start: Context, literal: string): Context => {
  let c = start
  for (let at = 0; at < literal.length;) {
    const [next, taken] = step(c, literal.slice(at))
    c = next
    at += taken
  }
  return c
}

/** Where two branches meet. Inside a tag, an added attribute leaves the tag as it was. */
const join = (a: Context, b: Context): Context => {
  const inTag = (c: Context) => (c.state === "attrName" ? context({ state: "tag", element: c.element }) : c)
  const [x, y] = [inTag(a), inTag(b)]
  const same = x.state === y.state && x.element === y.element && x.attribute === y.attribute && x.quote === y.quote
  if (!same) throw templateError("branches end in different HTML contexts")
  return x.url === y.url ? x : { ...x, url: "unknown" }
}

/** The escaper for a value landing in context `c`, and the context after it. */
const escaperFor = (c: Context): readonly [(value: unknown) => string, Context] => {
  switch (c.state) {
    case "text":
    case "rcdata":
      return [escapeHTML, c]
    case "script":
      return [escapeScript, c]
    case "value":
      if (c.quote === " ") throw templateError("a value in an unquoted attribute")
      if (c.attribute === "forbidden") throw templateError("a value in an event handler, style or markup attribute")
      if (c.attribute === "plain") return [escapeHTML, c]
      if (c.url === "unknown") throw templateError("a value in an ambiguous part of a URL")
      if (c.url === "query") return [(v) => escapeHTML(encodeQueryValue(v)), c]
      if (c.url === "path") return [(v) => escapeHTML(normalizeURL(v)), c]
      return [(v) => escapeHTML(filterURL(v)), c]
    case "beforeValue":
    case "tag":
    case "attrName":
      throw templateError("a value where a tag or attribute name, or an opening quote, belongs")
  }
}

// ---- compiling

export type Compiled =
  | string
  | { readonly type: "value"; readonly pipe: Pipe; readonly escape: (value: unknown) => string }
  | {
      readonly type: "if" | "with" | "range"
      readonly pipe: Pipe
      readonly body: ReadonlyArray<Compiled>
      readonly otherwise: ReadonlyArray<Compiled>
    }
  | { readonly type: "call"; readonly arg: Pipe | undefined; readonly body: ReadonlyArray<Compiled> }

interface Result {
  readonly nodes: ReadonlyArray<Compiled>
  readonly end: Context
}

/** Attaches escapers to the trees. The returned function compiles a template run as a whole page. */
export const compiler = (trees: ReadonlyMap<string, ReadonlyArray<Node>>) => {
  // A template is compiled once for each context it is called from.
  const done = new Map<string, Result>()
  const open = new Set<string>()

  const template = (name: string, start: Context): Result => {
    const tree = trees.get(name)
    if (tree === undefined) throw templateError(`no such template "${name}"`)
    const key = `${name} ${JSON.stringify(start)}`
    const cached = done.get(key)
    if (cached !== undefined) return cached
    if (open.has(key)) throw templateError(`template "${name}" calls itself`)
    open.add(key)
    const result = list(tree, start)
    open.delete(key)
    done.set(key, result)
    return result
  }

  const list = (tree: ReadonlyArray<Node>, start: Context): Result => {
    let c = start
    const nodes: Array<Compiled> = []
    for (const node of tree) {
      switch (node.type) {
        case "text":
          c = follow(c, node.text)
          nodes.push(node.text)
          break
        case "value": {
          if (node.pipe.variables.length > 0) {
            nodes.push({ type: "value", pipe: node.pipe, escape: () => "" })
            break
          }
          const [escape, next] = escaperFor(c)
          c = next
          nodes.push({ type: "value", pipe: node.pipe, escape })
          break
        }
        case "call": {
          const called = template(node.name, c)
          c = called.end
          nodes.push({ type: "call", arg: node.arg, body: called.nodes })
          break
        }
        default: {
          const body = list(node.body, c)
          // A loop may run again, so its end must lead back to its start.
          if (node.type === "range") c = join(c, body.end)
          const otherwise = list(node.otherwise, c)
          c = join(body.end, otherwise.end)
          nodes.push({ type: node.type, pipe: node.pipe, body: body.nodes, otherwise: otherwise.nodes })
        }
      }
    }
    return { nodes, end: c }
  }

  return (name: string): ReadonlyArray<Compiled> => {
    const { nodes, end } = template(name, context())
    if (end.state !== "text") throw templateError(`template "${name}" ends inside a tag, attribute or raw element`)
    return nodes
  }
}
