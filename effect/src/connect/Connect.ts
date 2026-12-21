// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * How to point an app at this gateway: its base URLs, and each client's snippets
 * (internal/connect). The page and the CLI both render from here, so they cannot
 * disagree (DESIGN §30.3). It knows nothing about the gateway.
 */
import { Data } from "effect"
import { isIPv6 } from "node:net"
import { clientTemplates, type ClientTemplate, type FieldTemplate, type Preset } from "./clients.ts"

export {
  CHECKED,
  GROUP_AGENTS,
  GROUP_APPS,
  GROUP_CODE,
  GROUPS,
  PRESETS,
  UNUSABLE,
  type Limit,
  type Preset
} from "./clients.ts"

/** Stands for the key wherever a snippet must hold it literally. */
export const KEY_TOKEN = "YOUR_LOCALBASE_KEY"
/** Stands for the model when none is known yet. */
export const MODEL_TOKEN = "YOUR_MODEL_ID"
/** The variable snippets read the key from. */
export const KEY_ENV = "LOCALBASE_API_KEY"
/** Marks what has only been compared with a client's own documentation. */
export const NOT_RUN_LABEL = "Follows the client's docs, not run"

/**
 * The reference launch's context, for a model whose real figure is not known. Clients use
 * it to budget, so too small is the safe side.
 */
const FALLBACK_CONTEXT = 8192
/** The gateway's own default for max_tokens. */
export const MAX_OUTPUT_TOKENS = 4096
/**
 * The smallest context a person may ask the snippets for. Below it a coding agent's own
 * instructions and tools leave no room to work.
 */
export const MIN_CONTEXT = 2048

/** What a snippet points at. */
export interface Target {
  /** Ends in /v1. */
  readonly baseURL: string
  /** "" or absent prints MODEL_TOKEN. */
  readonly model?: string
  /** The model's effective context here; 0 or absent when unknown. */
  readonly context?: number
  /** "" or absent prints KEY_TOKEN. */
  readonly key?: string
  /** Absent is "default". A client without the preset renders its default. */
  readonly preset?: Preset
}

/** One value a person types into a client's settings. */
export interface Field {
  readonly label: string
  readonly value: string
}

/** One thing to copy. `main` marks the one that does the job, which the CLI prints on stdout. */
export interface Snippet {
  readonly label: string
  /** Where it goes, when it is a file; "" otherwise. */
  readonly path: string
  /** sh, python, javascript, json, yaml, text. */
  readonly language: string
  readonly text: string
  readonly main: boolean
  readonly fields: ReadonlyArray<Field>
  /** NOT_RUN_LABEL on a client nobody has run these with; "" otherwise. */
  readonly status: string
}

/** One app, with what its own documentation says today. */
export interface Client {
  readonly id: string
  readonly name: string
  readonly group: string
  readonly docs: string
  readonly note: string
  /** These snippets have been run for real against a gateway. */
  readonly run: boolean
  readonly snippets: ReadonlyArray<Snippet>
  /** A snippet holds the model's context (its template has @CONTEXT@). Not part of the JSON. */
  readonly usesContext: boolean
  /** The presets it can render, default first. Not part of the JSON. */
  readonly presets: ReadonlyArray<Preset>
  /** The preset its snippets follow. Not part of the JSON. */
  readonly preset: Preset
  /** For a preset other than default, what it changes; "" otherwise. Not part of the JSON. */
  readonly presetNote: string
}

/** An address an app can use. */
export interface Base {
  readonly label: string
  readonly url: string
  readonly note: string
}

/** Go's JSON for a snippet: empty path, fields and status are left out. */
export const snippetJSON = (s: Snippet) => ({
  label: s.label,
  ...(s.path !== "" ? { path: s.path } : {}),
  language: s.language,
  text: s.text,
  main: s.main,
  ...(s.fields.length > 0 ? { fields: s.fields.map((f) => ({ label: f.label, value: f.value })) } : {}),
  ...(s.status !== "" ? { status: s.status } : {})
})

/** Go's JSON for a client (encoding/json of connect.Client): usesContext is not in it. */
export const clientJSON = (c: Client) => ({
  id: c.id,
  name: c.name,
  group: c.group,
  docs: c.docs,
  ...(c.note !== "" ? { note: c.note } : {}),
  run: c.run,
  snippets: c.snippets.map(snippetJSON)
})

/** Go's JSON for a base: an empty note is left out. */
export const baseJSON = (b: Base) => ({ label: b.label, url: b.url, ...(b.note !== "" ? { note: b.note } : {}) })

/** Go's net.SplitHostPort. */
export const splitHostPort = (hostport: string): readonly [string, string] | undefined => {
  const i = hostport.lastIndexOf(":")
  if (i < 0) return undefined
  let host: string
  let j = 0
  let k = 0
  if (hostport.startsWith("[")) {
    const end = hostport.indexOf("]")
    if (end < 0 || end + 1 === hostport.length || end + 1 !== i) return undefined
    host = hostport.slice(1, end)
    j = 1
    k = end + 1
  } else {
    host = hostport.slice(0, i)
    if (host.includes(":")) return undefined
  }
  if (hostport.indexOf("[", j) >= 0 || hostport.indexOf("]", k) >= 0) return undefined
  return [host, hostport.slice(i + 1)]
}

/** Go's net.JoinHostPort. */
export const joinHostPort = (host: string, port: string) =>
  host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`

/** Go's net.ParseIP(host).IsUnspecified(): 0.0.0.0, ::, or either spelled another way. */
const isUnspecifiedIP = (host: string): boolean => {
  if (host === "0.0.0.0") return true
  if (!isIPv6(host) || host.includes("%")) return false
  const normal = new URL(`http://[${host}]/`).hostname
  return normal === "[::]" || normal === "[::ffff:0:0]"
}

/**
 * The addresses, from where the gateway listens and from the public origin browser
 * sign-in is configured with ("" when none). edgeAccess: that origin is behind Cloudflare
 * Access, which answers before the gateway does.
 */
export const baseURLs = (listen: string, origin: string, edgeAccess: boolean): Array<Base> => {
  const out: Array<Base> = []
  const split = splitHostPort(listen)
  if (split !== undefined) {
    let [host] = split
    const port = split[1]
    let note = ""
    if (host === "" || isUnspecifiedIP(host)) {
      host = "127.0.0.1"
      note =
        "It also listens on this computer's other addresses. From another device, use the address you reach this computer by."
    }
    out.push({ label: "This computer", url: "http://" + joinHostPort(host, port) + "/v1", note })
  }
  if (origin !== "") {
    out.push({
      label: "Your public address",
      url: (origin.endsWith("/") ? origin.slice(0, -1) : origin) + "/v1",
      note: edgeAccess
        ? "Cloudflare Access answers this address before LocalBase does, so an app also has to get past it: a service token, or a bypass rule for /v1/*. LocalBase still checks the key."
        : ""
    })
  }
  return out
}

export class InvalidBaseURL extends Data.TaggedError("InvalidBaseURL")<{ readonly message: string }> {}

const INVALID_BASE_URL = "expected an http or https address, such as https://example.com or https://example.com/v1"

// The URL is handled as a byte string (one UTF-16 code unit per byte), as Go handles it.
const toBytes = (s: string): string => {
  let out = ""
  for (const b of new TextEncoder().encode(s)) out += String.fromCharCode(b)
  return out
}
const fromBytes = (b: string): string => new TextDecoder().decode(Uint8Array.from(b, (c) => c.charCodeAt(0)))

// Go's strings.TrimSpace (unicode.IsSpace). String.prototype.trim also strips U+FEFF and keeps U+0085.
const SPACE = "[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]"
const trimSpace = (s: string) => s.replace(new RegExp(`^${SPACE}+|${SPACE}+$`, "g"), "")

// Go's url.shouldEscape(c, encodeHost) is false for these ASCII bytes.
const HOST_OK = /^[A-Za-z0-9\-._~!$&'()*+,;=:[\]<>"]$/
// Go's url.validEncoded(s, encodePath) accepts these bytes as they are.
const PATH_OK = /^[A-Za-z0-9\-._~!$&'()*+,;=:@[\]/%]$/
// Go's url.shouldEscape(c, encodePath) is false for these bytes.
const PATH_KEEP = /^[A-Za-z0-9\-._~$&+,/:;=@]$/

const isHex = (c: string) => /^[0-9a-fA-F]$/.test(c)

/** Go's url.unescape for a host, zone or path, over bytes; undefined where Go returns an error. */
const unescape = (s: string, mode: "host" | "zone" | "path"): string | undefined => {
  let out = ""
  for (let i = 0; i < s.length;) {
    const c = s[i]!
    if (c === "%") {
      if (i + 2 >= s.length || !isHex(s[i + 1]!) || !isHex(s[i + 2]!)) return undefined
      const v = parseInt(s.slice(i + 1, i + 3), 16)
      const is25 = s.slice(i, i + 3) === "%25"
      if (mode === "host" && v < 0x80 && !is25) return undefined
      if (mode === "zone" && !is25 && v !== 0x20 && !(v < 0x80 && HOST_OK.test(String.fromCharCode(v))))
        return undefined
      out += String.fromCharCode(v)
      i += 3
    } else {
      if (mode !== "path" && c.charCodeAt(0) < 0x80 && !HOST_OK.test(c)) return undefined
      out += c
      i++
    }
  }
  return out
}

/** Go's parseIPv4Fields: four decimal octets, no leading zeros. */
const parsesAsIPv4 = (s: string): boolean => {
  const fields = s.split(".")
  return fields.length === 4 && fields.every((f) => /^(0|[1-9][0-9]{0,2})$/.test(f) && Number(f) <= 255)
}

/** Go's netip.parseIPv6, as a yes or no. */
const parsesAsIPv6 = (input: string): boolean => {
  let s = input
  const pct = s.indexOf("%")
  if (pct >= 0) {
    if (pct === s.length - 1) return false
    s = s.slice(0, pct)
  }
  let ellipsis = -1
  if (s.startsWith("::")) {
    ellipsis = 0
    s = s.slice(2)
    if (s === "") return true
  }
  let i = 0
  while (i < 16) {
    const group = /^[0-9a-fA-F]*/.exec(s)![0]
    if (group.length > 4) return false
    if (group === "") return false
    if (s[group.length] === ".") {
      if ((ellipsis < 0 && i !== 12) || i + 4 > 16 || !parsesAsIPv4(s)) return false
      s = ""
      i += 4
      break
    }
    i += 2
    s = s.slice(group.length)
    if (s === "") break
    if (s[0] !== ":" || s.length === 1) return false
    s = s.slice(1)
    if (s[0] === ":") {
      if (ellipsis >= 0) return false
      ellipsis = i
      s = s.slice(1)
      if (s === "") break
    }
  }
  if (s !== "") return false
  return i < 16 ? ellipsis >= 0 : ellipsis < 0
}

/** Go's netip.ParseAddr: which family the string parses as, or undefined. */
const parseAddr = (s: string): 4 | 6 | undefined => {
  for (const c of s) {
    if (c === ".") return parsesAsIPv4(s) ? 4 : undefined
    if (c === ":") return parsesAsIPv6(s) ? 6 : undefined
    if (c === "%") return undefined
  }
  return undefined
}

const validOptionalPort = (p: string) => /^(:[0-9]*)?$/.test(p)

/** Go's url.parseHost (Go 1.26.11, http and https): the host unescaped, or undefined where Go returns an error. */
const parseHost = (host: string): string | undefined => {
  const open = host.lastIndexOf("[")
  if (open > 0) return undefined
  if (open === 0) {
    const close = host.lastIndexOf("]")
    if (close < 0) return undefined
    const colonPort = host.slice(close + 1)
    if (!validOptionalPort(colonPort)) return undefined
    const hostname = host.slice(1, close)
    const zone = hostname.indexOf("%25")
    const name =
      zone >= 0
        ? [unescape(hostname.slice(0, zone), "host"), unescape(hostname.slice(zone), "zone")]
        : [unescape(hostname, "host")]
    if (name.some((part) => part === undefined)) return undefined
    const unescaped = name.join("")
    // Only an IPv6 address may be in brackets (an IPv4-mapped one is IPv6).
    if (parseAddr(unescaped) !== 6) return undefined
    return "[" + unescaped + "]" + colonPort
  }
  // Strict colons (urlstrictcolons): everything from the first colon is the port.
  const colon = host.indexOf(":")
  if (colon >= 0 && !validOptionalPort(host.slice(colon))) return undefined
  return unescape(host, "host")
}

/** Go's (*url.URL).EscapedPath for a path as written (bytes). */
const escapedPath = (raw: string): string | undefined => {
  const decoded = unescape(raw, "path")
  if (decoded === undefined) return undefined
  if ([...raw].every((c) => PATH_OK.test(c))) return raw
  let out = ""
  for (const c of decoded) {
    out += PATH_KEEP.test(c) ? c : "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")
  }
  return out
}

/**
 * An address a person gave, as its /v1 URL. Follows Go's url.Parse: the scheme is
 * lowercased, the host unescaped, the path kept in its escaped form.
 */
export const normalizeBaseURL = (raw: string): string | InvalidBaseURL => {
  const invalid = new InvalidBaseURL({ message: INVALID_BASE_URL })
  const s = toBytes(trimSpace(raw))
  if (/[\x00-\x1f\x7f]/.test(s)) return invalid
  const hash = s.indexOf("#")
  if (hash >= 0 && s.slice(hash + 1) !== "") return invalid
  let rest = hash >= 0 ? s.slice(0, hash) : s
  const scheme = /^([A-Za-z][A-Za-z0-9+\-.]*):/.exec(rest)
  if (scheme === null) return invalid
  const lowered = scheme[1]!.toLowerCase()
  if (lowered !== "http" && lowered !== "https") return invalid
  rest = rest.slice(scheme[0].length)
  const q = rest.indexOf("?")
  if (q >= 0) {
    if (rest.slice(q + 1) !== "") return invalid
    rest = rest.slice(0, q)
  }
  if (!rest.startsWith("//")) return invalid
  rest = rest.slice(2)
  const slash = rest.indexOf("/")
  const authority = slash >= 0 ? rest.slice(0, slash) : rest
  if (authority.includes("@")) return invalid // a user, or an error parsing one
  const host = parseHost(authority)
  if (host === undefined || host === "") return invalid
  let p = escapedPath(slash >= 0 ? rest.slice(slash) : "")
  if (p === undefined) return invalid
  if (p.endsWith("/")) p = p.slice(0, -1)
  if (!p.endsWith("/v1")) p += "/v1"
  // Go returns the host's bytes as they are; bytes that are not UTF-8 become U+FFFD here.
  return fromBytes(`${lowered}://${host}${p}`)
}

/** Go's encoding/json for a string: <, >, &, U+2028 and U+2029 escaped, a lone surrogate U+FFFD. */
export const goJSONString = (v: string): string =>
  JSON.stringify(v.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "�"))
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll(" ", "\\u2028")
    .replaceAll(" ", "\\u2029")

/**
 * Makes a value safe where a template places it. Every template puts values inside double
 * quotes (JSON, Python, JavaScript, YAML) or single quotes (sh), and sh bodies are JSON
 * too. Ids reach here validated; this is so a strange one still cannot turn into a
 * command or broken JSON.
 */
const escape = (language: string, v: string): string => {
  const s = goJSONString(v).slice(1, -1)
  return language === "sh" ? s.replaceAll("'", "'\\''") : s
}

const trimV1 = (u: string) => (u.endsWith("/v1") ? u.slice(0, -3) : u)

/**
 * strings.NewReplacer: one pass from the left, replacements are never scanned again, and
 * only the given marks match, so an unknown @NAME@ does not consume a following mark.
 */
export const replaceMarks = (text: string, marks: Record<string, string>): string =>
  text.replace(new RegExp(`@(${Object.keys(marks).join("|")})@`, "g"), (_, name: string) => marks[name] ?? "")

const fill = (language: string, text: string, t: Target): string => {
  const model = t.model || MODEL_TOKEN
  const key = t.key || KEY_TOKEN
  const context = t.context !== undefined && t.context > 0 ? t.context : FALLBACK_CONTEXT
  return replaceMarks(text, {
    BASE: escape(language, t.baseURL),
    ROOT: escape(language, trimV1(t.baseURL)),
    MODEL: escape(language, model),
    KEY: escape(language, key),
    ENV: KEY_ENV,
    CONTEXT: String(context),
    OUTPUT: String(Math.min(MAX_OUTPUT_TOKENS, Math.trunc(context / 2)))
  })
}

/** For a value typed into a settings field: nothing is escaped. */
const fillPlain = (text: string, t: Target): string =>
  replaceMarks(text, { BASE: t.baseURL, MODEL: t.model || MODEL_TOKEN, KEY: t.key || KEY_TOKEN })

const usesContextMark = (s: { readonly text?: string; readonly fields?: ReadonlyArray<FieldTemplate> }) =>
  (s.text ?? "").includes("@CONTEXT@") || (s.fields ?? []).some((f) => f.value.includes("@CONTEXT@"))

/** The presets a client template can render, default first. */
const presetsOf = (c: ClientTemplate): Array<Preset> =>
  c.lowLatency === undefined ? ["default"] : ["default", "low-latency"]

const render = (c: ClientTemplate, t: Target): Client => {
  const run = c.run ?? false
  const low = t.preset === "low-latency" ? c.lowLatency : undefined
  const snippets = low?.snippets ?? c.snippets
  return {
    id: c.id,
    name: c.name,
    group: c.group,
    docs: c.docs.startsWith("/") ? trimV1(t.baseURL) + c.docs : c.docs, // this gateway's own
    note: fill("text", c.note ?? "", t),
    run,
    usesContext: snippets.some(usesContextMark),
    presets: presetsOf(c),
    preset: low === undefined ? "default" : "low-latency",
    presetNote: low?.why ?? "",
    snippets: snippets.map((s): Snippet => {
      const fields = (s.fields ?? []).map((f) => ({ label: f.label, value: fillPlain(f.value, t) }))
      return {
        label: s.label,
        path: fill("text", s.path ?? "", t),
        language: s.language,
        text:
          fields.length > 0
            ? fields.map((f) => `${f.label}: ${f.value}`).join("\n")
            : fill(s.language, s.text ?? "", t),
        main: s.main ?? false,
        fields,
        status: run ? "" : NOT_RUN_LABEL
      }
    })
  }
}

/** Every client rendered for a target, in display order. */
export const clients = (t: Target): Array<Client> => clientTemplates.map((c) => render(c, t))

/** One client rendered, or undefined. */
export const find = (id: string, t: Target): Client | undefined => {
  const c = clientTemplates.find((x) => x.id === id)
  return c === undefined ? undefined : render(c, t)
}

/** The ids of the clients that can render a preset, in display order. */
export const idsWith = (preset: Preset): Array<string> =>
  clientTemplates.filter((c) => presetsOf(c).includes(preset)).map((c) => c.id)

/** The client ids in display order. */
export const ids = (): Array<string> => clientTemplates.map((c) => c.id)
