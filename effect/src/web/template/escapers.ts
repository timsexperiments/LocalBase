// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * html/template's escaping functions (html.go, js.go, url.go, css.go, content.go): what the escaper
 * appends to each action for the context its output lands in.
 */
import {
  ContentType,
  Delim,
  Element,
  State,
  attrType,
  ctx,
  decodeCSS,
  delimEnds,
  indexAnyOf,
  isCSSNmchar,
  isHex,
  isInTag,
  isJSIdentPart,
  transitionFunc,
  type Context
} from "./context.ts"
import { Content, sprint } from "./values.ts"

export const FILTER_FAILSAFE = "ZgotmplZ"

const kindOf: Record<Content["kind"], ContentType> = {
  css: ContentType.CSS,
  html: ContentType.HTML,
  htmlAttr: ContentType.HTMLAttr,
  js: ContentType.JS,
  jsStr: ContentType.JSStr,
  url: ContentType.URL,
  srcset: ContentType.Srcset
}

/** content.go's stringify: one typed value keeps its type; anything else is fmt.Sprint, nil dropped. */
export const stringify = (args: ReadonlyArray<unknown>): [string, ContentType] => {
  if (args.length === 1) {
    const a = args[0]
    if (typeof a === "string") return [a, ContentType.Plain]
    if (a instanceof Content) return [a.value, kindOf[a.kind]]
  }
  return [sprint(args.filter((a) => a !== undefined && a !== null)), ContentType.Plain]
}

// ---- HTML

type Table = Record<number, string>

const htmlReplacementTable: Table = {
  0: "�",
  0x22: "&#34;",
  0x26: "&amp;",
  0x27: "&#39;",
  0x2b: "&#43;",
  0x3c: "&lt;",
  0x3e: "&gt;"
}
const htmlNormReplacementTable: Table = { ...htmlReplacementTable }
delete htmlNormReplacementTable[0x26]
const htmlNospaceReplacementTable: Table = {
  0: "&#xfffd;",
  0x09: "&#9;",
  0x0a: "&#10;",
  0x0b: "&#11;",
  0x0c: "&#12;",
  0x0d: "&#13;",
  0x20: "&#32;",
  0x22: "&#34;",
  0x26: "&amp;",
  0x27: "&#39;",
  0x2b: "&#43;",
  0x3c: "&lt;",
  0x3d: "&#61;",
  0x3e: "&gt;",
  0x60: "&#96;"
}
const htmlNospaceNormReplacementTable: Table = { ...htmlNospaceReplacementTable }
delete htmlNospaceNormReplacementTable[0x26]

const htmlReplacer = (s: string, table: Table, badRunes: boolean): string => {
  let out = ""
  let changed = false
  for (const ch of s) {
    const r = ch.codePointAt(0) as number
    const repl = r < 0x80 ? table[r] : undefined
    if (repl !== undefined) {
      out += repl
      changed = true
    } else if (!badRunes && ((r >= 0xfdd0 && r <= 0xfdef) || (r >= 0xfff0 && r <= 0xffff))) {
      out += `&#x${r.toString(16)};`
      changed = true
    } else out += ch
  }
  return changed ? out : s
}

/** Go's stripTags: the text of some HTML, for an attribute. */
const stripTags = (html: string): string => {
  let b = ""
  const s = html
  let c: Context = ctx()
  let i = 0
  let allText = true
  while (i !== s.length) {
    if (c.delim === Delim.None) {
      let st = c.state
      if (c.element !== Element.None && !isInTag(st)) st = State.RCDATA
      const [d, nread] = transitionFunc[st](c, s.slice(i))
      const i1 = i + nread
      if (c.state === State.Text || c.state === State.RCDATA) {
        let j = i1
        if (d.state !== c.state) {
          for (let j1 = j - 1; j1 >= i; j1--) {
            if (s[j1] === "<") {
              j = j1
              break
            }
          }
        }
        b += s.slice(i, j)
      } else allText = false
      c = d
      i = i1
      continue
    }
    const k = indexAnyOf(s.slice(i), delimEnds[c.delim])
    if (k < 0) break
    let i1 = i + k
    if (c.delim !== Delim.SpaceOrTagEnd) i1++
    c = ctx({ state: State.Tag, element: c.element })
    i = i1
  }
  if (allText) return html
  if (c.state === State.Text || c.state === State.RCDATA) b += s.slice(i)
  return b
}

export const htmlEscaper = (...args: Array<unknown>): string => {
  const [s, t] = stringify(args)
  if (t === ContentType.HTML) return s
  return htmlReplacer(s, htmlReplacementTable, true)
}

export const attrEscaper = (...args: Array<unknown>): string => {
  const [s, t] = stringify(args)
  if (t === ContentType.HTML) return htmlReplacer(stripTags(s), htmlNormReplacementTable, true)
  return htmlReplacer(s, htmlReplacementTable, true)
}

export const rcdataEscaper = (...args: Array<unknown>): string => {
  const [s, t] = stringify(args)
  if (t === ContentType.HTML) return htmlReplacer(s, htmlNormReplacementTable, true)
  return htmlReplacer(s, htmlReplacementTable, true)
}

export const htmlNospaceEscaper = (...args: Array<unknown>): string => {
  const [s, t] = stringify(args)
  if (s === "") return FILTER_FAILSAFE
  if (t === ContentType.HTML) return htmlReplacer(stripTags(s), htmlNospaceNormReplacementTable, false)
  return htmlReplacer(s, htmlNospaceReplacementTable, false)
}

export const htmlNameFilter = (...args: Array<unknown>): string => {
  const [s0, t] = stringify(args)
  if (t === ContentType.HTMLAttr) return s0
  if (s0.length === 0) return FILTER_FAILSAFE
  const s = s0.toLowerCase()
  if (attrType(s) !== ContentType.Plain) return FILTER_FAILSAFE
  if (!/^[0-9a-z]*$/.test(s)) return FILTER_FAILSAFE
  return s
}

export const commentEscaper = (..._args: Array<unknown>): string => ""

// ---- JS

const lowUnicode = (r: number): string | undefined => {
  if (r >= 0x20) return undefined
  switch (r) {
    case 0x09:
      return "\\t"
    case 0x0a:
      return "\\n"
    case 0x0c:
      return "\\f"
    case 0x0d:
      return "\\r"
    default:
      return "\\u00" + r.toString(16).padStart(2, "0")
  }
}

const jsStrReplacementTable: Table = {
  0: "\\u0000",
  0x09: "\\t",
  0x0a: "\\n",
  0x0b: "\\u000b",
  0x0c: "\\f",
  0x0d: "\\r",
  0x22: "\\u0022",
  0x60: "\\u0060",
  0x26: "\\u0026",
  0x27: "\\u0027",
  0x2b: "\\u002b",
  0x2f: "\\/",
  0x3c: "\\u003c",
  0x3e: "\\u003e",
  0x5c: "\\\\"
}
const jsBqStrReplacementTable: Table = { ...jsStrReplacementTable, 0x24: "\\u0024", 0x7b: "\\u007b", 0x7d: "\\u007d" }
const jsStrNormReplacementTable: Table = { ...jsStrReplacementTable }
delete jsStrNormReplacementTable[0x5c]
const jsRegexpReplacementTable: Table = {
  0: "\\u0000",
  0x09: "\\t",
  0x0a: "\\n",
  0x0b: "\\u000b",
  0x0c: "\\f",
  0x0d: "\\r",
  0x22: "\\u0022",
  0x24: "\\$",
  0x26: "\\u0026",
  0x27: "\\u0027",
  0x28: "\\(",
  0x29: "\\)",
  0x2a: "\\*",
  0x2b: "\\u002b",
  0x2d: "\\-",
  0x2e: "\\.",
  0x2f: "\\/",
  0x3c: "\\u003c",
  0x3e: "\\u003e",
  0x3f: "\\?",
  0x5b: "\\[",
  0x5c: "\\\\",
  0x5d: "\\]",
  0x5e: "\\^",
  0x7b: "\\{",
  0x7c: "\\|",
  0x7d: "\\}"
}

const replace = (s: string, table: Table): string => {
  let out = ""
  let changed = false
  for (const ch of s) {
    const r = ch.codePointAt(0) as number
    const repl =
      lowUnicode(r) ??
      (r < 0x80 ? table[r] : undefined) ??
      (r === 0x2028 ? "\\u2028" : r === 0x2029 ? "\\u2029" : undefined)
    if (repl !== undefined) {
      out += repl
      changed = true
    } else out += ch
  }
  return changed ? out : s
}

export const jsStrEscaper = (...args: Array<unknown>): string => {
  const [s, t] = stringify(args)
  return replace(s, t === ContentType.JSStr ? jsStrNormReplacementTable : jsStrReplacementTable)
}

export const jsTmplLitEscaper = (...args: Array<unknown>): string =>
  replace(stringify(args)[0], jsBqStrReplacementTable)

export const jsRegexpEscaper = (...args: Array<unknown>): string => {
  const s = replace(stringify(args)[0], jsRegexpReplacementTable)
  return s === "" ? "(?:)" : s
}

/** Go's json.Marshal of a value a JS context receives (HTML-safe, as Go escapes <, >, &). */
const goJSON = (v: unknown): string | undefined => {
  const text = JSON.stringify(v === undefined ? null : v)
  if (text === undefined) return undefined
  return text
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
}

export const jsValEscaper = (...args: Array<unknown>): string => {
  let a: unknown
  if (args.length === 1) {
    a = args[0]
    if (a instanceof Content && a.kind === "js") return a.value
    if (a instanceof Content && a.kind === "jsStr") return `"${a.value}"`
    if (a instanceof Content) a = a.value
  } else a = sprint(args)
  const b = goJSON(a)
  if (b === undefined || b.length === 0) return " null "
  const first = b[0] as string
  const last = b[b.length - 1] as string
  if (isJSIdentPart(first) || isJSIdentPart(last)) return " " + b + " "
  return b
}

// ---- URLs

const isSafeURL = (s: string): boolean => {
  const colon = s.indexOf(":")
  if (colon >= 0) {
    const protocol = s.slice(0, colon)
    if (!protocol.includes("/")) {
      const p = protocol.toLowerCase()
      if (p !== "http" && p !== "https" && p !== "mailto") return false
    }
  }
  return true
}

export const urlFilter = (...args: Array<unknown>): string => {
  const [s, t] = stringify(args)
  if (t === ContentType.URL) return s
  if (!isSafeURL(s)) return "#" + FILTER_FAILSAFE
  return s
}

const utf8 = new TextEncoder()

/** processURLOnto: percent-encodes the UTF-8 bytes a URL may not hold as they are. */
const processURL = (s: string, norm: boolean): string => {
  const bytes = utf8.encode(s)
  let out = ""
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i] as number
    const ch = String.fromCharCode(c)
    if ("!#$&*+,/:;=?@[]".includes(ch)) {
      if (norm) {
        out += ch
        continue
      }
    } else if ("-._~".includes(ch)) {
      out += ch
      continue
    } else if (ch === "%") {
      if (
        norm &&
        i + 2 < bytes.length &&
        isHex(String.fromCharCode(bytes[i + 1] as number)) &&
        isHex(String.fromCharCode(bytes[i + 2] as number))
      ) {
        out += ch
        continue
      }
    } else if ((c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39)) {
      out += ch
      continue
    }
    out += "%" + c.toString(16).padStart(2, "0")
  }
  return out
}

export const urlEscaper = (...args: Array<unknown>): string => {
  const [s, t] = stringify(args)
  return processURL(s, t === ContentType.URL)
}

export const urlNormalizer = (...args: Array<unknown>): string => processURL(stringify(args)[0], true)

const isHTMLSpace = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\f" || c === "\r"
const isHTMLSpaceOrASCIIAlnum = (c: string) => isHTMLSpace(c) || /^[A-Za-z0-9]$/.test(c)

const filterSrcsetElement = (s: string, left: number, right: number): string => {
  let start = left
  while (start < right && isHTMLSpace(s[start] as string)) start++
  let end = right
  for (let i = start; i < right; i++) {
    if (isHTMLSpace(s[i] as string)) {
      end = i
      break
    }
  }
  const url = s.slice(start, end)
  if (isSafeURL(url)) {
    let ok = true
    for (let i = end; i < right; i++) if (!isHTMLSpaceOrASCIIAlnum(s[i] as string)) ok = false
    if (ok) return s.slice(left, start) + processURL(url, true) + s.slice(end, right)
  }
  return "#" + FILTER_FAILSAFE
}

export const srcsetFilterAndEscaper = (...args: Array<unknown>): string => {
  const [s, t] = stringify(args)
  if (t === ContentType.Srcset) return s
  if (t === ContentType.URL) return processURL(s, true).replace(/,/g, "%2c")
  let out = ""
  let written = 0
  for (let i = 0; i < s.length; i++) {
    if (s[i] === ",") {
      out += filterSrcsetElement(s, written, i) + ","
      written = i + 1
    }
  }
  return out + filterSrcsetElement(s, written, s.length)
}

// ---- CSS

const cssReplacementTable: Table = {
  0: "\\0",
  0x09: "\\9",
  0x0a: "\\a",
  0x0c: "\\c",
  0x0d: "\\d",
  0x22: "\\22",
  0x26: "\\26",
  0x27: "\\27",
  0x28: "\\28",
  0x29: "\\29",
  0x2b: "\\2b",
  0x2f: "\\2f",
  0x3a: "\\3a",
  0x3b: "\\3b",
  0x3c: "\\3c",
  0x3e: "\\3e",
  0x5c: "\\\\",
  0x7b: "\\7b",
  0x7d: "\\7d"
}

export const cssEscaper = (...args: Array<unknown>): string => {
  const s = stringify(args)[0]
  const chars = [...s]
  let out = ""
  let changed = false
  chars.forEach((ch, i) => {
    const r = ch.codePointAt(0) as number
    const repl = r < 0x80 ? cssReplacementTable[r] : undefined
    if (repl === undefined) {
      out += ch
      return
    }
    changed = true
    out += repl
    const next = chars[i + 1]
    if (repl !== "\\\\" && (next === undefined || isHex(next) || "\t\n\f\r ".includes(next))) out += " "
  })
  return changed ? out : s
}

export const cssValueFilter = (...args: Array<unknown>): string => {
  const [s, t] = stringify(args)
  if (t === ContentType.CSS) return s
  const b = decodeCSS(s)
  let id = ""
  for (let i = 0; i < b.length; i++) {
    const c = b[i] as string
    if ("\0\"'()/;@[\\]`{}<>".includes(c)) return FILTER_FAILSAFE
    if (c === "-") {
      if (i !== 0 && b[i - 1] === "-") return FILTER_FAILSAFE
    } else if (c.charCodeAt(0) < 0x80 && isCSSNmchar(c.charCodeAt(0))) id += c
  }
  id = id.toLowerCase()
  if (id.includes("expression") || id.includes("mozbinding")) return FILTER_FAILSAFE
  return b
}

/** evalArgs: what a predefined escaper given several arguments receives. */
export const evalArgs = (...args: Array<unknown>): string => {
  if (args.length === 1 && typeof args[0] === "string") return args[0]
  return sprint(args)
}

export const escaperFuncs: Record<string, (...args: Array<unknown>) => string> = {
  _html_template_attrescaper: attrEscaper,
  _html_template_commentescaper: commentEscaper,
  _html_template_cssescaper: cssEscaper,
  _html_template_cssvaluefilter: cssValueFilter,
  _html_template_htmlnamefilter: htmlNameFilter,
  _html_template_htmlescaper: htmlEscaper,
  _html_template_jsregexpescaper: jsRegexpEscaper,
  _html_template_jsstrescaper: jsStrEscaper,
  _html_template_jstmpllitescaper: jsTmplLitEscaper,
  _html_template_jsvalescaper: jsValEscaper,
  _html_template_nospaceescaper: htmlNospaceEscaper,
  _html_template_rcdataescaper: rcdataEscaper,
  _html_template_srcsetescaper: srcsetFilterAndEscaper,
  _html_template_urlescaper: urlEscaper,
  _html_template_urlfilter: urlFilter,
  _html_template_urlnormalizer: urlNormalizer,
  _eval_args_: evalArgs
}
