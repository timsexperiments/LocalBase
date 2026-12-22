// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * How to point an app at this gateway: its base URLs and each client's snippets. The page and the CLI
 * both render from here, so they cannot disagree. It knows nothing about the gateway.
 */
import { Data } from "effect"
import { isIPv6 } from "node:net"
import * as address from "../shared/address.ts"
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

/** A snippet as JSON: an empty path, fields or status is left out. */
export const snippetJSON = (s: Snippet) => ({
  label: s.label,
  ...(s.path !== "" ? { path: s.path } : {}),
  language: s.language,
  text: s.text,
  main: s.main,
  ...(s.fields.length > 0 ? { fields: s.fields.map((f) => ({ label: f.label, value: f.value })) } : {}),
  ...(s.status !== "" ? { status: s.status } : {})
})

/** A client as JSON. */
export const clientJSON = (c: Client) => ({
  id: c.id,
  name: c.name,
  group: c.group,
  docs: c.docs,
  ...(c.note !== "" ? { note: c.note } : {}),
  run: c.run,
  snippets: c.snippets.map(snippetJSON)
})

/** A base as JSON: an empty note is left out. */
export const baseJSON = (b: Base) => ({ label: b.label, url: b.url, ...(b.note !== "" ? { note: b.note } : {}) })

export const splitHostPort = (hostport: string): readonly [string, string] | undefined => {
  const parts = address.splitHostPort(hostport)
  return parts && [parts.host, parts.port]
}

/** 0.0.0.0, ::, or either spelled another way. */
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
    out.push({ label: "This computer", url: "http://" + address.joinHostPort(host, port) + "/v1", note })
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

/** An address a person gave, as its /v1 URL. */
export const normalizeBaseURL = (raw: string): string | InvalidBaseURL => {
  const invalid = new InvalidBaseURL({ message: INVALID_BASE_URL })
  const text = raw.trim()
  // The URL parser drops tabs and newlines and accepts "http:host", so both are refused first.
  if (/[\x00-\x1f\x7f]/.test(text) || !/^https?:\/\/[^/\\]/i.test(text) || !URL.canParse(text)) return invalid
  const url = new URL(text)
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return invalid
  const path = url.pathname.replace(/\/$/, "")
  return `${url.protocol}//${url.host}${path.endsWith("/v1") ? path : path + "/v1"}`
}

/**
 * Makes a value safe where a template places it. Every template puts values inside double
 * quotes (JSON, Python, JavaScript, YAML) or single quotes (sh), and sh bodies are JSON
 * too. Ids reach here validated; this is so a strange one still cannot turn into a
 * command or broken JSON.
 */
const escape = (language: string, v: string): string => {
  const s = JSON.stringify(v).slice(1, -1)
  return language === "sh" ? s.replaceAll("'", "'\\''") : s
}

const trimV1 = (u: string) => (u.endsWith("/v1") ? u.slice(0, -3) : u)

/**
 * One pass from the left: replacements are never scanned again, and only the given marks match, so an
 * unknown @NAME@ does not consume a following mark.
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
