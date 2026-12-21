// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * html/template's parse contexts and the transitions between them (context.go, transition.go,
 * attr.go, js.go's nextJSCtx, css.go's decoding): which kind of text an action's output lands in.
 * Strings stand in for Go's byte slices; every character the transitions look at is ASCII.
 */

export enum State {
  Text,
  Tag,
  AttrName,
  AfterName,
  BeforeValue,
  HTMLCmt,
  RCDATA,
  Attr,
  URL,
  Srcset,
  JS,
  JSDqStr,
  JSSqStr,
  JSTmplLit,
  JSRegexp,
  JSBlockCmt,
  JSLineCmt,
  JSHTMLOpenCmt,
  JSHTMLCloseCmt,
  CSS,
  CSSDqStr,
  CSSSqStr,
  CSSDqURL,
  CSSSqURL,
  CSSURL,
  CSSBlockCmt,
  CSSLineCmt,
  Error,
  Dead
}

export enum Delim {
  None,
  DoubleQuote,
  SingleQuote,
  SpaceOrTagEnd
}

export enum UrlPart {
  None,
  PreQuery,
  QueryOrFrag,
  Unknown
}

export enum JsCtx {
  Regexp,
  DivOp,
  Unknown
}

export enum Element {
  None,
  Script,
  Style,
  Textarea,
  Title
}

export enum Attr {
  None,
  Script,
  ScriptType,
  Style,
  URL,
  Srcset
}

export interface Context {
  readonly state: State
  readonly delim: Delim
  readonly urlPart: UrlPart
  readonly jsCtx: JsCtx
  readonly jsBraceDepth: ReadonlyArray<number>
  readonly attr: Attr
  readonly element: Element
  readonly err?: string
  /** A break or continue node, for range loops. */
  readonly n?: unknown
}

export const ctx = (over: Partial<Context> = {}): Context => ({
  state: State.Text,
  delim: Delim.None,
  urlPart: UrlPart.None,
  jsCtx: JsCtx.Regexp,
  jsBraceDepth: [],
  attr: Attr.None,
  element: Element.None,
  ...over
})

export const errorCtx = (err: string): Context => ctx({ state: State.Error, err })

export const eq = (c: Context, d: Context): boolean =>
  c.state === d.state &&
  c.delim === d.delim &&
  c.urlPart === d.urlPart &&
  c.jsCtx === d.jsCtx &&
  c.attr === d.attr &&
  c.element === d.element &&
  c.err === d.err

/** The name of a template's copy for a context (Go's mangle). Only uniqueness matters here. */
export const mangle = (c: Context, name: string): string => {
  if (c.state === State.Text) return name
  let s = `${name}$htmltemplate_${c.state}`
  if (c.delim !== Delim.None) s += `_d${c.delim}`
  if (c.urlPart !== UrlPart.None) s += `_u${c.urlPart}`
  if (c.jsCtx !== JsCtx.Regexp) s += `_j${c.jsCtx}`
  if (c.attr !== Attr.None) s += `_a${c.attr}`
  if (c.element !== Element.None) s += `_e${c.element}`
  return s
}

export const isComment = (s: State): boolean =>
  s === State.HTMLCmt ||
  s === State.JSBlockCmt ||
  s === State.JSLineCmt ||
  s === State.JSHTMLOpenCmt ||
  s === State.JSHTMLCloseCmt ||
  s === State.CSSBlockCmt ||
  s === State.CSSLineCmt

export const isInTag = (s: State): boolean =>
  s === State.Tag || s === State.AttrName || s === State.AfterName || s === State.BeforeValue || s === State.Attr

export const isInScriptLiteral = (s: State): boolean =>
  s === State.JSDqStr || s === State.JSSqStr || s === State.JSTmplLit || s === State.JSRegexp

// ---- attributes (attr.go)

export enum ContentType {
  Plain,
  CSS,
  HTML,
  HTMLAttr,
  JS,
  JSStr,
  URL,
  Srcset,
  Unsafe
}

const P = ContentType.Plain
const U = ContentType.Unsafe
const L = ContentType.URL
const attrTypeMap: Record<string, ContentType> = {
  accept: P,
  "accept-charset": U,
  action: L,
  alt: P,
  archive: L,
  async: U,
  autocomplete: P,
  autofocus: P,
  autoplay: P,
  background: L,
  border: P,
  checked: P,
  cite: L,
  challenge: U,
  charset: U,
  class: P,
  classid: L,
  codebase: L,
  cols: P,
  colspan: P,
  content: U,
  contenteditable: P,
  contextmenu: P,
  controls: P,
  coords: P,
  crossorigin: U,
  data: L,
  datetime: P,
  default: P,
  defer: U,
  dir: P,
  dirname: P,
  disabled: P,
  draggable: P,
  dropzone: P,
  enctype: U,
  for: P,
  form: U,
  formaction: L,
  formenctype: U,
  formmethod: U,
  formnovalidate: U,
  formtarget: P,
  headers: P,
  height: P,
  hidden: P,
  high: P,
  href: L,
  hreflang: P,
  "http-equiv": U,
  icon: L,
  id: P,
  ismap: P,
  keytype: U,
  kind: P,
  label: P,
  lang: P,
  language: U,
  list: P,
  longdesc: L,
  loop: P,
  low: P,
  manifest: L,
  max: P,
  maxlength: P,
  media: P,
  mediagroup: P,
  method: U,
  min: P,
  multiple: P,
  name: P,
  novalidate: U,
  open: P,
  optimum: P,
  pattern: U,
  placeholder: P,
  poster: L,
  profile: L,
  preload: P,
  pubdate: P,
  radiogroup: P,
  readonly: P,
  rel: U,
  required: P,
  reversed: P,
  rows: P,
  rowspan: P,
  sandbox: U,
  spellcheck: P,
  scope: P,
  scoped: P,
  seamless: P,
  selected: P,
  shape: P,
  size: P,
  sizes: P,
  span: P,
  src: L,
  srcdoc: ContentType.HTML,
  srclang: P,
  srcset: ContentType.Srcset,
  start: P,
  step: P,
  style: ContentType.CSS,
  tabindex: P,
  target: P,
  title: P,
  type: U,
  usemap: L,
  value: U,
  width: P,
  wrap: P,
  xmlns: L
}

export const attrType = (input: string): ContentType => {
  let name = input
  if (name.startsWith("data-")) name = name.slice(5)
  else {
    const colon = name.indexOf(":")
    if (colon >= 0) {
      if (name.slice(0, colon) === "xmlns") return ContentType.URL
      name = name.slice(colon + 1)
    }
  }
  const t = Object.hasOwn(attrTypeMap, name) ? attrTypeMap[name] : undefined
  if (t !== undefined) return t
  if (name.startsWith("on")) return ContentType.JS
  if (name.includes("src") || name.includes("uri") || name.includes("url")) return ContentType.URL
  return ContentType.Plain
}

// ---- JS (js.go)

const jsWhitespace =
  "\f\n\r\t\v \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

export const isJSIdentPart = (c: string): boolean => /^[$0-9A-Z_a-z]$/.test(c)

const regexpPrecederKeywords = new Set([
  "break",
  "case",
  "continue",
  "delete",
  "do",
  "else",
  "finally",
  "in",
  "instanceof",
  "return",
  "throw",
  "try",
  "typeof",
  "void"
])

export const nextJSCtx = (input: string, preceding: JsCtx): JsCtx => {
  let end = input.length
  while (end > 0 && jsWhitespace.includes(input[end - 1] as string)) end--
  const s = input.slice(0, end)
  if (s.length === 0) return preceding
  const n = s.length
  const c = s[n - 1] as string
  switch (c) {
    case "+":
    case "-": {
      let start = n - 1
      while (start > 0 && s[start - 1] === c) start--
      return (n - start) % 2 === 1 ? JsCtx.Regexp : JsCtx.DivOp
    }
    case ".":
      return n !== 1 && /[0-9]/.test(s[n - 2] as string) ? JsCtx.DivOp : JsCtx.Regexp
    case ",":
    case "<":
    case ">":
    case "=":
    case "*":
    case "%":
    case "&":
    case "|":
    case "^":
    case "?":
    case "!":
    case "~":
    case "(":
    case "[":
    case ":":
    case ";":
    case "{":
    case "}":
      return JsCtx.Regexp
    default: {
      let j = n
      while (j > 0 && isJSIdentPart(s[j - 1] as string)) j--
      if (regexpPrecederKeywords.has(s.slice(j))) return JsCtx.Regexp
    }
  }
  return JsCtx.DivOp
}

export const isJSType = (input: string): boolean => {
  const semi = input.indexOf(";")
  const t = (semi >= 0 ? input.slice(0, semi) : input).toLowerCase().trim()
  return [
    "application/ecmascript",
    "application/javascript",
    "application/json",
    "application/ld+json",
    "application/x-ecmascript",
    "application/x-javascript",
    "module",
    "text/ecmascript",
    "text/javascript",
    "text/javascript1.0",
    "text/javascript1.1",
    "text/javascript1.2",
    "text/javascript1.3",
    "text/javascript1.4",
    "text/javascript1.5",
    "text/jscript",
    "text/livescript",
    "text/x-ecmascript",
    "text/x-javascript"
  ].includes(t)
}

// ---- CSS (css.go)

export const isHex = (c: string | undefined): boolean => c !== undefined && /^[0-9a-fA-F]$/.test(c)

export const isCSSNmchar = (r: number): boolean =>
  (r >= 0x61 && r <= 0x7a) ||
  (r >= 0x41 && r <= 0x5a) ||
  (r >= 0x30 && r <= 0x39) ||
  r === 0x2d ||
  r === 0x5f ||
  (r >= 0x80 && r <= 0xd7ff) ||
  (r >= 0xe000 && r <= 0xfffd) ||
  (r >= 0x10000 && r <= 0x10ffff)

export const endsWithCSSKeyword = (b: string, kw: string): boolean => {
  const i = b.length - kw.length
  if (i < 0) return false
  if (i !== 0) {
    const r = b.codePointAt(i - 1) ?? 0
    if (isCSSNmchar(r)) return false
  }
  return b.slice(i).toLowerCase() === kw
}

const skipCSSSpace = (c: string): string => {
  if (c.length === 0) return c
  switch (c[0]) {
    case "\t":
    case "\n":
    case "\f":
    case " ":
      return c.slice(1)
    case "\r":
      return c[1] === "\n" ? c.slice(2) : c.slice(1)
  }
  return c
}

export const decodeCSS = (input: string): string => {
  if (!input.includes("\\")) return input
  let s = input
  let b = ""
  while (s.length !== 0) {
    let i = s.indexOf("\\")
    if (i === -1) i = s.length
    b += s.slice(0, i)
    s = s.slice(i)
    if (s.length < 2) break
    if (isHex(s[1])) {
      let j = 2
      while (j < s.length && j < 7 && isHex(s[j])) j++
      let r = parseInt(s.slice(1, j), 16)
      if (r > 0x10ffff) {
        r = Math.floor(r / 16)
        j--
      }
      b += r >= 0xd800 && r <= 0xdfff ? "�" : String.fromCodePoint(r)
      s = skipCSSSpace(s.slice(j))
    } else {
      const cp = s.codePointAt(1) ?? 0
      const w = cp > 0xffff ? 2 : 1
      b += s.slice(1, 1 + w)
      s = s.slice(1 + w)
    }
  }
  return b
}

// ---- HTML entities (enough of html.UnescapeString for attribute values)

const namedEntities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  colon: ":",
  sol: "/",
  quest: "?",
  num: "#",
  lpar: "(",
  rpar: ")",
  equals: "=",
  semi: ";",
  comma: ",",
  period: ".",
  Tab: "\t",
  NewLine: "\n"
}

export const unescapeHTML = (s: string): string =>
  s.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);?/g, (m, body: string) => {
    if (body.startsWith("#")) {
      const n = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      if (n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return "�"
      return String.fromCodePoint(n)
    }
    const v = namedEntities[body]
    return v ?? m
  })

// ---- transitions (transition.go)

type Transition = (c: Context, s: string) => [Context, number]

const eatWhiteSpace = (s: string, i: number): number => {
  for (let j = i; j < s.length; j++) {
    const c = s[j]
    if (c !== " " && c !== "\t" && c !== "\n" && c !== "\f" && c !== "\r") return j
  }
  return s.length
}

const asciiAlpha = (c: string | undefined) => c !== undefined && /^[A-Za-z]$/.test(c)
const asciiAlphaNum = (c: string | undefined) => c !== undefined && /^[A-Za-z0-9]$/.test(c)

const elementNameMap: Record<string, Element> = {
  script: Element.Script,
  style: Element.Style,
  textarea: Element.Textarea,
  title: Element.Title
}

const eatTagName = (s: string, i: number): [number, Element] => {
  if (i === s.length || !asciiAlpha(s[i])) return [i, Element.None]
  let j = i + 1
  while (j < s.length) {
    const x = s[j]
    if (asciiAlphaNum(x)) {
      j++
      continue
    }
    if ((x === ":" || x === "-") && j + 1 < s.length && asciiAlphaNum(s[j + 1])) {
      j += 2
      continue
    }
    break
  }
  return [j, elementNameMap[s.slice(i, j).toLowerCase()] ?? Element.None]
}

const eatAttrName = (s: string, i: number): [number, string | undefined] => {
  for (let j = i; j < s.length; j++) {
    switch (s[j]) {
      case " ":
      case "\t":
      case "\n":
      case "\f":
      case "\r":
      case "=":
      case ">":
        return [j, undefined]
      case "'":
      case '"':
      case "<":
        return [-1, `${JSON.stringify(s[j])} in attribute name: ${JSON.stringify(s.slice(0, 32))}`]
    }
  }
  return [s.length, undefined]
}

const tText: Transition = (c, s) => {
  let k = 0
  for (;;) {
    const found = s.indexOf("<", k)
    if (found < 0 || found + 1 === s.length) return [c, s.length]
    let i = found
    if (s.startsWith("<!--", i)) return [ctx({ state: State.HTMLCmt }), i + 4]
    i++
    let end = false
    if (s[i] === "/") {
      if (i + 1 === s.length) return [c, s.length]
      end = true
      i++
    }
    const [j, e] = eatTagName(s, i)
    if (j !== i) return [ctx({ state: State.Tag, element: end ? Element.None : e }), j]
    k = j
  }
}

const elementContentType: Record<Element, State> = {
  [Element.None]: State.Text,
  [Element.Script]: State.JS,
  [Element.Style]: State.CSS,
  [Element.Textarea]: State.RCDATA,
  [Element.Title]: State.RCDATA
}

const tTag: Transition = (c, s) => {
  const i = eatWhiteSpace(s, 0)
  if (i === s.length) return [c, s.length]
  if (s[i] === ">") return [ctx({ state: elementContentType[c.element], element: c.element }), i + 1]
  const [j, err] = eatAttrName(s, i)
  if (err !== undefined) return [errorCtx(err), s.length]
  if (i === j)
    return [errorCtx(`expected space, attr name, or end of tag, but got ${JSON.stringify(s.slice(i))}`), s.length]
  const attrName = s.slice(i, j).toLowerCase()
  let attr = Attr.None
  if (c.element === Element.Script && attrName === "type") attr = Attr.ScriptType
  else {
    switch (attrType(attrName)) {
      case ContentType.URL:
        attr = Attr.URL
        break
      case ContentType.CSS:
        attr = Attr.Style
        break
      case ContentType.JS:
        attr = Attr.Script
        break
      case ContentType.Srcset:
        attr = Attr.Srcset
        break
    }
  }
  return [ctx({ state: j === s.length ? State.AttrName : State.AfterName, element: c.element, attr }), j]
}

const tAttrName: Transition = (c, s) => {
  const [i, err] = eatAttrName(s, 0)
  if (err !== undefined) return [errorCtx(err), s.length]
  if (i !== s.length) return [{ ...c, state: State.AfterName }, i]
  return [c, i]
}

const tAfterName: Transition = (c, s) => {
  const i = eatWhiteSpace(s, 0)
  if (i === s.length) return [c, s.length]
  if (s[i] !== "=") return [{ ...c, state: State.Tag }, i]
  return [{ ...c, state: State.BeforeValue }, i + 1]
}

export const attrStartStates: Record<Attr, State> = {
  [Attr.None]: State.Attr,
  [Attr.Script]: State.JS,
  [Attr.ScriptType]: State.Attr,
  [Attr.Style]: State.CSS,
  [Attr.URL]: State.URL,
  [Attr.Srcset]: State.Srcset
}

const tBeforeValue: Transition = (c, s) => {
  let i = eatWhiteSpace(s, 0)
  if (i === s.length) return [c, s.length]
  let delim = Delim.SpaceOrTagEnd
  if (s[i] === "'") {
    delim = Delim.SingleQuote
    i++
  } else if (s[i] === '"') {
    delim = Delim.DoubleQuote
    i++
  }
  return [{ ...c, state: attrStartStates[c.attr], delim }, i]
}

const tHTMLCmt: Transition = (c, s) => {
  const i = s.indexOf("-->")
  if (i !== -1) return [ctx(), i + 3]
  return [c, s.length]
}

const specialTagEndMarkers: Record<Element, string> = {
  [Element.None]: "",
  [Element.Script]: "script",
  [Element.Style]: "style",
  [Element.Textarea]: "textarea",
  [Element.Title]: "title"
}

const indexTagEnd = (input: string, tag: string): number => {
  let s = input
  let res = 0
  while (s.length > 0) {
    const i = s.indexOf("</")
    if (i === -1) return -1
    s = s.slice(i + 2)
    if (tag.length <= s.length && s.slice(0, tag.length).toLowerCase() === tag) {
      s = s.slice(tag.length)
      if (s.length > 0 && "> \t\n\f/".includes(s[0] as string)) return res + i
      res += tag.length
    }
    res += i + 2
  }
  return -1
}

export const tSpecialTagEnd: Transition = (c, s) => {
  if (c.element !== Element.None) {
    if (c.element === Element.Script && (isInScriptLiteral(c.state) || isComment(c.state))) return [c, s.length]
    const i = indexTagEnd(s, specialTagEndMarkers[c.element])
    if (i !== -1) return [ctx(), i]
  }
  return [c, s.length]
}

const tAttr: Transition = (c, s) => [c, s.length]

const tURL: Transition = (c, s) => {
  if (/[#?]/.test(s)) return [{ ...c, urlPart: UrlPart.QueryOrFrag }, s.length]
  if (s.length !== eatWhiteSpace(s, 0) && c.urlPart === UrlPart.None)
    return [{ ...c, urlPart: UrlPart.PreQuery }, s.length]
  return [c, s.length]
}

const tJS: Transition = (c0, s) => {
  let c = c0
  const m = /["`'/{}<\-#]/.exec(s)
  if (m === null) return [{ ...c, jsCtx: nextJSCtx(s, c.jsCtx) }, s.length]
  let i = m.index
  c = { ...c, jsCtx: nextJSCtx(s.slice(0, i), c.jsCtx) }
  switch (s[i]) {
    case '"':
      c = { ...c, state: State.JSDqStr, jsCtx: JsCtx.Regexp }
      break
    case "'":
      c = { ...c, state: State.JSSqStr, jsCtx: JsCtx.Regexp }
      break
    case "`":
      c = { ...c, state: State.JSTmplLit, jsCtx: JsCtx.Regexp }
      break
    case "/":
      if (i + 1 < s.length && s[i + 1] === "/") {
        c = { ...c, state: State.JSLineCmt }
        i++
      } else if (i + 1 < s.length && s[i + 1] === "*") {
        c = { ...c, state: State.JSBlockCmt }
        i++
      } else if (c.jsCtx === JsCtx.Regexp) c = { ...c, state: State.JSRegexp }
      else if (c.jsCtx === JsCtx.DivOp) c = { ...c, jsCtx: JsCtx.Regexp }
      else return [errorCtx(`'/' could start a division or regexp: ${JSON.stringify(s.slice(i, i + 32))}`), s.length]
      break
    case "<":
      if (i + 3 < s.length && s.startsWith("<!--", i)) {
        c = { ...c, state: State.JSHTMLOpenCmt }
        i += 3
      }
      break
    case "-":
      if (i + 2 < s.length && s.startsWith("-->", i)) {
        c = { ...c, state: State.JSHTMLCloseCmt }
        i += 2
      }
      break
    case "#":
      if (i + 1 < s.length && s[i + 1] === "!") {
        c = { ...c, state: State.JSLineCmt }
        i++
      }
      break
    case "{": {
      if (c.jsBraceDepth.length === 0) return [c, i + 1]
      const d = [...c.jsBraceDepth]
      d[d.length - 1] = (d[d.length - 1] as number) + 1
      c = { ...c, jsBraceDepth: d }
      break
    }
    case "}": {
      if (c.jsBraceDepth.length === 0) return [c, i + 1]
      const d = [...c.jsBraceDepth]
      d[d.length - 1] = (d[d.length - 1] as number) - 1
      if ((d[d.length - 1] as number) >= 0) return [{ ...c, jsBraceDepth: d }, i + 1]
      d.pop()
      c = { ...c, jsBraceDepth: d, state: State.JSTmplLit }
      break
    }
  }
  return [c, i + 1]
}

const tJSTmpl: Transition = (c, s) => {
  let k = 0
  for (;;) {
    const m = /[`\\$]/.exec(s.slice(k))
    if (m === null) break
    let i = k + m.index
    switch (s[i]) {
      case "\\":
        i++
        if (i === s.length) return [errorCtx(`unfinished escape sequence in JS string: ${JSON.stringify(s)}`), s.length]
        break
      case "$":
        if (s.length >= i + 2 && s[i + 1] === "{") {
          return [{ ...c, jsBraceDepth: [...c.jsBraceDepth, 0], state: State.JS }, i + 2]
        }
        break
      case "`":
        return [{ ...c, state: State.JS }, i + 1]
    }
    k = i + 1
  }
  return [c, s.length]
}

const tJSDelimited: Transition = (c, s) => {
  const specials = c.state === State.JSSqStr ? "\\'" : c.state === State.JSRegexp ? "\\/[]" : '\\"'
  let k = 0
  let inCharset = false
  for (;;) {
    let i = -1
    for (let j = k; j < s.length; j++) {
      if (specials.includes(s[j] as string)) {
        i = j
        break
      }
    }
    if (i < 0) break
    switch (s[i]) {
      case "\\":
        i++
        if (i === s.length) return [errorCtx(`unfinished escape sequence in JS string: ${JSON.stringify(s)}`), s.length]
        break
      case "[":
        inCharset = true
        break
      case "]":
        inCharset = false
        break
      case "/":
        if (i > 0 && i + 7 <= s.length && s.slice(i - 1, i + 7).toLowerCase() === "</script") i++
        else if (!inCharset) return [{ ...c, state: State.JS, jsCtx: JsCtx.DivOp }, i + 1]
        break
      default:
        if (!inCharset) return [{ ...c, state: State.JS, jsCtx: JsCtx.DivOp }, i + 1]
    }
    k = i + 1
  }
  if (inCharset) return [errorCtx(`unfinished JS regexp charset: ${JSON.stringify(s)}`), s.length]
  return [c, s.length]
}

const tBlockCmt: Transition = (c, s) => {
  const i = s.indexOf("*/")
  if (i === -1) return [c, s.length]
  return [{ ...c, state: c.state === State.JSBlockCmt ? State.JS : State.CSS }, i + 2]
}

const tLineCmt: Transition = (c, s) => {
  const js = c.state !== State.CSSLineCmt
  const terminators = js ? "\n\r\u2028\u2029" : "\n\f\r"
  for (let i = 0; i < s.length; i++) {
    if (terminators.includes(s[i] as string)) return [{ ...c, state: js ? State.JS : State.CSS }, i]
  }
  return [c, s.length]
}

const tCSS: Transition = (c, s) => {
  let k = 0
  for (;;) {
    const m = /[("'/]/.exec(s.slice(k))
    if (m === null) return [c, s.length]
    const i = k + m.index
    switch (s[i]) {
      case "(": {
        const p = s.slice(0, i).replace(/[\t\n\f\r ]+$/, "")
        if (endsWithCSSKeyword(p, "url")) {
          const rest = s.slice(i + 1)
          let j = s.length - rest.replace(/^[\t\n\f\r ]+/, "").length
          if (j !== s.length && s[j] === '"') return [{ ...c, state: State.CSSDqURL }, j + 1]
          if (j !== s.length && s[j] === "'") return [{ ...c, state: State.CSSSqURL }, j + 1]
          void j
          return [{ ...c, state: State.CSSURL }, (j = s.length - rest.replace(/^[\t\n\f\r ]+/, "").length)]
        }
        break
      }
      case "/":
        if (i + 1 < s.length) {
          if (s[i + 1] === "/") return [{ ...c, state: State.CSSLineCmt }, i + 2]
          if (s[i + 1] === "*") return [{ ...c, state: State.CSSBlockCmt }, i + 2]
        }
        break
      case '"':
        return [{ ...c, state: State.CSSDqStr }, i + 1]
      case "'":
        return [{ ...c, state: State.CSSSqStr }, i + 1]
    }
    k = i + 1
  }
}

const tCSSStr: Transition = (c0, s) => {
  let c = c0
  const endAndEsc =
    c.state === State.CSSDqStr || c.state === State.CSSDqURL
      ? '\\"'
      : c.state === State.CSSSqStr || c.state === State.CSSSqURL
        ? "\\'"
        : "\\\t\n\f\r )"
  let k = 0
  for (;;) {
    let i = -1
    for (let j = k; j < s.length; j++) {
      if (endAndEsc.includes(s[j] as string)) {
        i = j
        break
      }
    }
    if (i < 0) {
      const [c1, nread] = tURL(c, decodeCSS(s.slice(k)))
      return [c1, k + nread]
    }
    if (s[i] === "\\") {
      i++
      if (i === s.length) return [errorCtx(`unfinished escape sequence in CSS string: ${JSON.stringify(s)}`), s.length]
    } else {
      return [{ ...c, state: State.CSS }, i + 1]
    }
    c = tURL(c, decodeCSS(s.slice(0, i + 1)))[0]
    k = i + 1
  }
}

const tError: Transition = (c, s) => [c, s.length]

export const transitionFunc: Record<State, Transition> = {
  [State.Text]: tText,
  [State.Tag]: tTag,
  [State.AttrName]: tAttrName,
  [State.AfterName]: tAfterName,
  [State.BeforeValue]: tBeforeValue,
  [State.HTMLCmt]: tHTMLCmt,
  [State.RCDATA]: tSpecialTagEnd,
  [State.Attr]: tAttr,
  [State.URL]: tURL,
  [State.Srcset]: tURL,
  [State.JS]: tJS,
  [State.JSDqStr]: tJSDelimited,
  [State.JSSqStr]: tJSDelimited,
  [State.JSRegexp]: tJSDelimited,
  [State.JSTmplLit]: tJSTmpl,
  [State.JSBlockCmt]: tBlockCmt,
  [State.JSLineCmt]: tLineCmt,
  [State.JSHTMLOpenCmt]: tLineCmt,
  [State.JSHTMLCloseCmt]: tLineCmt,
  [State.CSS]: tCSS,
  [State.CSSDqStr]: tCSSStr,
  [State.CSSSqStr]: tCSSStr,
  [State.CSSDqURL]: tCSSStr,
  [State.CSSSqURL]: tCSSStr,
  [State.CSSURL]: tCSSStr,
  [State.CSSBlockCmt]: tBlockCmt,
  [State.CSSLineCmt]: tLineCmt,
  [State.Error]: tError,
  [State.Dead]: tError
}

export const delimEnds: Record<Delim, string> = {
  [Delim.None]: "",
  [Delim.DoubleQuote]: '"',
  [Delim.SingleQuote]: "'",
  [Delim.SpaceOrTagEnd]: " \t\n\f\r>"
}

const indexAny = (s: string, chars: string): number => {
  for (let i = 0; i < s.length; i++) if (chars.includes(s[i] as string)) return i
  return -1
}

/** Go's contextAfterText: the context after (some of) s, and how much of s that took. */
export const contextAfterText = (c0: Context, s: string): [Context, number] => {
  let c = c0
  if (c.delim === Delim.None) {
    const [c1, i] = tSpecialTagEnd(c, s)
    if (i === 0) return [c1, 0]
    return transitionFunc[c.state](c, s.slice(0, i))
  }
  let i = indexAny(s, delimEnds[c.delim])
  if (i === -1) i = s.length
  if (c.delim === Delim.SpaceOrTagEnd) {
    const j = indexAny(s.slice(0, i), "\"'<=`")
    if (j >= 0)
      return [errorCtx(`${JSON.stringify(s[j])} in unquoted attr: ${JSON.stringify(s.slice(0, i))}`), s.length]
  }
  if (i === s.length) {
    let u = unescapeHTML(s)
    while (u.length !== 0) {
      const [c1, i1] = transitionFunc[c.state](c, u)
      c = c1
      u = u.slice(i1)
    }
    return [c, s.length]
  }
  let element = c.element
  if (
    c.state === State.Attr &&
    c.element === Element.Script &&
    c.attr === Attr.ScriptType &&
    !isJSType(s.slice(0, i))
  ) {
    element = Element.None
  }
  if (c.delim !== Delim.SpaceOrTagEnd) i++
  return [ctx({ state: State.Tag, element }), i]
}

export const indexAnyOf = indexAny
