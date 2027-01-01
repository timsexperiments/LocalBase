// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The words of a web page, as plain text. The page is read once from start to end: nothing in it runs,
 * and nothing it names is fetched.
 */

export interface PageText {
  readonly title: string
  readonly text: string
}

export interface PageLink {
  /** As the page wrote it: it may be relative, or no address at all. */
  readonly href: string
  readonly words: string
  /** The line it is in, such as "Director | Jane Doe". Empty for a row of links, which says nothing of each. */
  readonly near: string
}

export interface WholePage extends PageText {
  /** The links in the text, in its order. */
  readonly links: ReadonlyArray<PageLink>
  /** Whether most of its text is the words of links that lead to other pages. */
  readonly list: boolean
  /** What the page's links are relative to, if it says so. */
  readonly base: string
  /** The day the page says it was published or changed, as YYYY-MM-DD, or "". */
  readonly date: string
}

/**
 * Characters that show nothing: controls, and what Unicode says to ignore, such as direction marks, zero-width
 * spaces, fillers, and the variation selectors and tags that can spell out words only a model sees. An emoji
 * loses only its style. Also half a character, which isn't text.
 */
const UNSEEN =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufff9-\ufffb\ufffe\uffff\p{Cs}\p{Default_Ignorable_Code_Point}]/gu
/** Braille with no dots: a space that isn't taken for one. */
const BLANK = /\u2800/g

const seen = (s: string): string => s.replace(UNSEEN, "").replace(BLANK, " ")

/** The first max characters, and never half of one. */
export const start = (s: string, max: number): string => {
  const last = s.charCodeAt(max - 1)
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)
}

/** Text as it was laid out, without what can't be seen. */
export const visible = (s: string): string => seen(s.replace(/\r\n?/g, "\n"))

/** One line of text, without what can't be seen, of at most max characters. */
export const plainLine = (s: string, max: number): string => {
  const line = seen(s).replace(/\s+/g, " ").trim()
  return line.length <= max ? line : start(line, max - 1).trimEnd() + "…"
}

const NAMED: Readonly<Record<string, string>> = {
  ...{ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ", shy: "" },
  ...{ ndash: "–", mdash: "—", hellip: "…", bull: "•", middot: "·", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”" },
  ...{ laquo: "«", raquo: "»", copy: "©", reg: "®", trade: "™", deg: "°", plusmn: "±", times: "×", divide: "÷" },
  ...{ frac12: "½", frac14: "¼", frac34: "¾", sup2: "²", sup3: "³", micro: "µ", para: "¶", sect: "§", minus: "−" },
  ...{ euro: "€", pound: "£", yen: "¥", cent: "¢", larr: "←", rarr: "→", uarr: "↑", darr: "↓", le: "≤", ge: "≥" },
  ...{ agrave: "à", aacute: "á", acirc: "â", atilde: "ã", auml: "ä", aring: "å", aelig: "æ", ccedil: "ç" },
  ...{ egrave: "è", eacute: "é", ecirc: "ê", euml: "ë", igrave: "ì", iacute: "í", icirc: "î", iuml: "ï" },
  ...{ ntilde: "ñ", ograve: "ò", oacute: "ó", ocirc: "ô", otilde: "õ", ouml: "ö", oslash: "ø", ugrave: "ù" },
  ...{ uacute: "ú", ucirc: "û", uuml: "ü", yacute: "ý", yuml: "ÿ", szlig: "ß" },
  ...{ Agrave: "À", Aacute: "Á", Acirc: "Â", Atilde: "Ã", Auml: "Ä", Aring: "Å", AElig: "Æ", Ccedil: "Ç" },
  ...{ Egrave: "È", Eacute: "É", Ecirc: "Ê", Euml: "Ë", Iacute: "Í", Ntilde: "Ñ", Oacute: "Ó", Ocirc: "Ô" },
  ...{ Ouml: "Ö", Oslash: "Ø", Uacute: "Ú", Uuml: "Ü" }
}

const decodeEntities = (s: string): string =>
  s.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,8}));?/g, (all, dec, hex, name) => {
    if (name !== undefined) return Object.hasOwn(NAMED, name) ? NAMED[name]! : all
    const code = dec !== undefined ? parseInt(dec, 10) : parseInt(hex, 16)
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ""
  })

/** Their content is text to the end tag, whatever it holds. */
const RAW = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript"])
/** Never part of what a page says. */
const DROPPED = new Set([
  ...["template", "svg", "math", "object", "canvas", "audio", "video", "select", "datalist", "dialog", "button"]
])
/** Menus and the like. Kept when a page has little else. */
const AROUND = new Set(["nav", "footer", "aside", "form", "menu"])
const VOID = new Set([
  ...["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]
])
const BLOCK = new Set([
  ...["address", "article", "aside", "blockquote", "body", "br", "caption", "center", "dd", "details", "div", "dl"],
  ...["dt", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header"],
  ...["hr", "li", "main", "menu", "nav", "ol", "p", "pre", "section", "summary", "table", "tbody", "tfoot"],
  ...["thead", "tr", "ul"]
])

/** An attribute and its value, if it has one. Read one after another, so each part of a tag is looked at once. */
const ATTRIBUTE = /([^\s"'=/]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s]*))?/g
const HIDING_STYLE = /display\s*:\s*none|visibility\s*:\s*hidden/i
/** A page that hides text from people can still mean it for a model. What a stylesheet hides isn't known here. */
const isHidden = (tag: string) => {
  if (!/hidden|style/i.test(tag)) return false
  for (const [, name, value = ""] of tag.matchAll(ATTRIBUTE)) {
    switch (name!.toLowerCase()) {
      case "hidden":
        return true
      case "aria-hidden":
        if (/^["']?\s*true/i.test(value)) return true
        break
      case "style":
        if (HIDING_STYLE.test(value)) return true
    }
  }
  return false
}
const attributes = (tag: string): Map<string, string> => {
  const found = new Map<string, string>()
  for (const [, name, value = ""] of tag.matchAll(ATTRIBUTE)) {
    const key = name!.toLowerCase()
    if (!found.has(key)) found.set(key, decodeEntities(value.replace(/^(["'])(.*)\1$/s, "$2")))
  }
  return found
}

const NAME = /[a-zA-Z][^\s/>]*/y

/** Which of a page's dates to believe, best first. */
const DATED = [
  ...["article:modified_time", "datemodified", "og:updated_time", "last-modified", "article:published_time"],
  ...["datepublished", "citation_publication_date", "citation_date", "dc.date.issued", "dc.date", "dcterms.date"],
  ...["date", "pubdate", "publish-date", "time"]
]
const JSON_DATE = /"(dateModified|datePublished)"\s{0,9}:\s{0,9}"([^"]{8,40})"/g

/** YYYY-MM-DD for a date that starts with a whole one, or "". */
const day = (s: string): string => {
  const [, y, m, d] = /^\s*((?:19|20)\d\d)[-/]?(\d\d)[-/]?(\d\d)(?!\d)/.exec(s) ?? []
  const iso = `${y}-${m}-${d}`
  return y !== undefined && !Number.isNaN(Date.parse(iso)) ? iso : ""
}

const MAX_LINKS = 500
const MAX_LINK_WORDS = 120
/** Characters of a link's line before it, and after it. */
const MAX_NEAR = 120

/** Where a tag ends: the ">" outside its quotes, or -1. */
const tagEnd = (html: string, from: number): number => {
  let quote = ""
  for (let i = from; i < html.length; i++) {
    const c = html[i]!
    if (quote !== "") {
      if (c === quote) quote = ""
    } else if (c === ">") return i
    else if ((c === '"' || c === "'") && html[i - 1] === "=") quote = c
  }
  return -1
}

const read = (html: string, lower: string, dropped: (name: string) => boolean): WholePage => {
  const out: Array<string> = []
  const links: Array<PageLink> = []
  let linked = 0
  const dates = new Map<string, string>()
  const dated = (key: string, given: string) => {
    const known = DATED.includes(key) ? day(given) : ""
    if (known !== "" && !dates.has(key)) dates.set(key, known)
  }
  const times = new Set<string>()
  let title = ""
  let base = ""
  // The link being read, and where its words and its line start in out.
  let link: { readonly href: string; readonly from: number; readonly line: number } | undefined
  /** Links whose line goes on, and where what follows them starts. */
  let waiting: Array<{ readonly at: number; readonly before: string; readonly to: number }> = []
  let line = 0
  const endLink = () => {
    if (link === undefined) return
    const { href, from } = link
    const inside = out.slice(from).map((s) => (/^\n+(?:#+ |- )?$/.test(s) ? " " : s))
    const all = plainLine(decodeEntities(inside.join("")), Infinity)
    if (!href.startsWith("#")) linked += all.length
    const words = plainLine(all, MAX_LINK_WORDS)
    if (words !== "" && links.length < MAX_LINKS) {
      let before = ""
      for (let i = from - 1; i >= link.line && before.length < MAX_NEAR; i--) before = out[i]!.slice(-MAX_NEAR) + before
      waiting.push({ at: links.length, before, to: out.length })
      links.push({ href, words, near: "" })
    }
    link = undefined
  }
  /** Characters said since a place in out, as far as it matters. */
  const lengthFrom = (from: number) => {
    let size = 0
    for (let i = from; i < out.length; i++) size += out[i]!.trim().length
    return size
  }
  const endLine = () => {
    // In a table each link's cells say what it is.
    const isRow =
      waiting.length > 2 &&
      !out.includes(" | ", line) &&
      waiting.reduce((n, { at }) => n + links[at]!.words.length, 0) > lengthFrom(line) / 2
    for (const { at, before, to } of waiting) {
      let after = ""
      for (let i = to; i < out.length && after.length < MAX_NEAR; i++) after += out[i]!.slice(0, MAX_NEAR)
      if (isRow) break
      const { href, words } = links[at]!
      const [start, end] = [before.slice(-MAX_NEAR), after.slice(0, MAX_NEAR)].map(decodeEntities)
      links[at] = { href, words, near: plainLine(`${start}${words}${end}`, 2 * MAX_NEAR + MAX_LINK_WORDS) }
    }
    waiting = []
    line = out.length
  }
  // The element being left out, and how many of its name are open inside it.
  let skip = ""
  let depth = 0
  const say = (s: string) => {
    if (skip === "" && s !== "") out.push(s)
  }
  let at = 0
  while (at < html.length) {
    const lt = html.indexOf("<", at)
    if (lt < 0) {
      say(html.slice(at))
      break
    }
    say(html.slice(at, lt))
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4)
      if (end < 0) break
      at = end + 3
      continue
    }
    const closing = html[lt + 1] === "/"
    NAME.lastIndex = lt + (closing ? 2 : 1)
    const name = NAME.exec(html)?.[0].toLowerCase()
    if (name === undefined) {
      // A doctype or another declaration, or a "<" that is only text.
      if (html[lt + 1] === "!" || html[lt + 1] === "?" || closing) {
        const end = html.indexOf(">", lt)
        if (end < 0) break
        at = end + 1
      } else {
        say("<")
        at = lt + 1
      }
      continue
    }
    const end = tagEnd(html, NAME.lastIndex)
    if (end < 0) break
    at = end + 1
    if (closing) {
      if (skip === name && --depth === 0) skip = ""
      else if (name === "a") endLink()
      else if (BLOCK.has(name) && name !== "li" && name !== "tr") {
        // What a list calls its next item belongs to that.
        if (skip === "" && name !== "dt") endLine()
        say("\n")
      } else if (name === "td" || name === "th") say(" | ")
      continue
    }
    if (RAW.has(name)) {
      const close = lower.indexOf("</" + name, at)
      const inner = html.slice(at, close < 0 ? html.length : close)
      if (name === "title" && title === "") title = inner
      if (name === "script" && /ld\+json/i.test(html.slice(lt, end)))
        for (const [, key, given] of inner.matchAll(JSON_DATE)) dated(key!.toLowerCase(), given!)
      if (close < 0) break
      at = close
      continue
    }
    if (skip !== "") {
      if (name === skip && !VOID.has(name)) depth++
      continue
    }
    const tag = html.slice(lt, end)
    if (!VOID.has(name) && !tag.endsWith("/") && (dropped(name) || (name !== "body" && isHidden(tag)))) {
      skip = name
      depth = 1
      continue
    }
    if (name === "a") {
      endLink()
      const a = attributes(tag)
      const href = a.get("href")
      if (href !== undefined && !/sponsored/i.test(a.get("rel") ?? "")) link = { href, from: out.length, line }
    } else if (name === "meta") {
      const a = attributes(tag)
      dated((a.get("property") ?? a.get("name") ?? a.get("itemprop") ?? "").toLowerCase(), a.get("content") ?? "")
    } else if (name === "time") times.add(day(attributes(tag).get("datetime") ?? ""))
    else if (name === "base" && base === "") base = attributes(tag).get("href") ?? ""
    if (BLOCK.has(name) && name !== "dd") endLine()
    if (name === "li") say("\n- ")
    else if (/^h[1-6]$/.test(name)) say("\n\n" + "#".repeat(Number(name[1])) + " ")
    else if (name === "p" || name === "table" || name === "pre") say("\n\n")
    else if (BLOCK.has(name)) say("\n")
  }
  endLink()
  endLine()
  // Several times are those of events or other articles, and don't say which is the page's.
  times.delete("")
  if (times.size === 1) dated("time", [...times][0]!)
  const text = tidy(decodeEntities(out.join("")))
  return {
    title: plainLine(decodeEntities(title), 300),
    text,
    links,
    list: linked > text.length / 2,
    base,
    date: dates.get(DATED.find((key) => dates.has(key)) ?? "") ?? ""
  }
}

/** Text without what can't be seen, and with no more white space than its paragraphs need. */
export const tidy = (s: string): string =>
  visible(s)
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^- *\n+(?=\S)/gm, "- ")
    .replace(/ \|$/gm, "")
    .trim()

/** A page this short with its menus left out may be all menus. */
const FEW = 200

export const htmlText = (html: string): WholePage => {
  // The same length as html, so places in one are places in the other.
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase())
  const main = read(html, lower, (name) => DROPPED.has(name) || AROUND.has(name))
  if (main.text.length >= FEW) return main
  const all = read(html, lower, (name) => DROPPED.has(name))
  return all.text.length > main.text.length ? all : main
}
