// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Settings: the account, the Hugging Face token, the computer's name, the default chat models, the
 * context size and the daily update check. Every read and change goes through the API as the signed-in person.
 */
import { Effect } from "effect"
import * as Auth from "../auth/auth.ts"
import * as CatalogSpec from "../catalog/spec.ts"
import { canChange } from "../usage/usage.ts"
import { apiErrorMessage } from "./api.ts"
import type { Data, UI } from "./core.ts"
import { computerName } from "./funcs.ts"
import { type Req, type Res, httpError } from "./http.ts"
import { encodeJSON, field, optionalString, parseInteger, parseJSON, record, str, strings } from "./json.ts"
import { isObject } from "../shared/guards.ts"
import { triedSays } from "../websearch/chosen.ts"
import { KNOWN, knownService, OTHER, PLAIN, SEARXNG } from "../websearch/known.ts"
import { PER_DAY_HELP } from "../websearch/other.ts"
import { managesRoles } from "./adminState.ts"

/** What each permission lets a person do, in order. */
export const PERMISSION_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["inference:chat", "Chat"],
  ["inference:image", "Create images"],
  ["inference:video", "Create video"],
  ["inference:speech", "Create speech"],
  ["inference:transcription", "Transcribe audio"],
  ["inference:embeddings", "Embeddings"],
  ["inference:decision", "Decisions"],
  ["models:read", "See models"],
  ["models:manage", "Manage models"],
  ["web:search", "Search the web in Chat"],
  ["tools:manage", "Add their own tools to Chat"],
  ["keys:read", "See API keys"],
  ["keys:manage", "Manage API keys"],
  ["access:read", "See access"],
  ["access:manage", "Manage access"],
  ["sessions:read", "See sessions"],
  ["sessions:revoke", "Sign out sessions"],
  ["system:read", "See metrics and everyone’s usage"],
  ["system:manage", "Manage usage counts, update checks and web search"]
]

/** The API's token status (never the token itself). */
interface HfStatus {
  readonly Configured: boolean
  readonly Source: string | undefined
  readonly EnvAvailable: boolean
  readonly Check:
    | {
        readonly State: string
        readonly Name: string | undefined
        readonly Role: string | undefined
        readonly Message: string
      }
    | undefined
}

const decodeHf = (v: unknown): HfStatus | undefined => {
  if (!isObject(v)) return undefined
  const o = v
  const c = isObject(o.check) ? o.check : undefined
  return {
    Configured: o.configured === true,
    Source: optionalString(o.source),
    EnvAvailable: o.envAvailable === true,
    Check:
      c === undefined
        ? undefined
        : { State: str(c.state), Name: optionalString(c.name), Role: optionalString(c.role), Message: str(c.message) }
  }
}

/** The token check in a sentence. */
const describe = (s: HfStatus): string => {
  const c = s.Check
  if (c === undefined) return ""
  if (c.State === "invalid") return "Hugging Face rejected this token. Save a fresh one."
  if (c.State === "unreachable") return c.Message
  const who = c.Name !== undefined && c.Name !== "" ? " for " + c.Name : ""
  const role = c.Role !== undefined && c.Role !== "" ? ` (${c.Role} access)` : ""
  return "Hugging Face accepted the token" + who + role + "."
}

export const settings = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const p = u.caller(r)
  const can = PERMISSION_LABELS.filter(([id]) => Auth.can(p, id)).map(([, label]) => label)
  const data: Data = { Can: can.join(" · ") }
  if (Auth.can(p, "models:manage")) {
    data.Token = yield* tokenData(u, r, undefined, "", "")
    data.ComputerName = yield* computerNameData(u, r, "", "")
    if (u.d.llm !== undefined) data.Context = yield* contextData(u, "", "")
  }
  if (Auth.can(p, "system:manage")) data.WebSearch = yield* webSearchData(u, r, "", "")
  else data.SearchNeedsRole = yield* managesRoles(u.d.store, p)
  if (Auth.can(p, "models:read") && u.d.llm !== undefined) data.Defaults = yield* defaultsData(u, r, "", "")
  if (Auth.can(p, "models:read")) data.Updates = yield* updateData(u, r, "", "")
  yield* u.render(r, w, "settings", data)
})

/** Reads the status (unless given) for the token card. */
const tokenData = Effect.fnUntraced(function* (
  u: UI,
  r: Req,
  status: HfStatus | undefined,
  notice: string,
  failure: string
) {
  let s = status
  if (s === undefined) {
    const res = yield* u.call(r, "GET", "/_localbase/hf-token", "", undefined)
    const msg = apiErrorMessage(res)
    if (msg !== "" || res.status !== 200) return { Error: msg !== "" ? msg : "Could not read the token status." }
    s = decodeHf(parseJSON(res.body))
    if (s === undefined) return { Error: "Could not read the token status." }
  }
  return { Status: s, Source: s.Source ?? "", Notice: notice, Error: failure }
})

/** Saves, checks or clears the token. */
export const hfToken = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const action = r.postFormValue("action")
  const body: Record<string, unknown> = { action }
  switch (action) {
    case "save": {
      const token = r.postFormValue("token").trim()
      if (token === "") {
        yield* tokenFragment(u, r, w, yield* tokenData(u, r, undefined, "", "Enter a token to save."))
        return
      }
      body.token = token
      break
    }
    case "validate":
    case "clear":
      break
    default:
      httpError(w, "Bad Request", 400)
      return
  }
  const res = yield* u.call(r, "POST", "/_localbase/hf-token", "application/json", encodeJSON(body))
  const msg = apiErrorMessage(res)
  if (msg !== "" || res.status !== 200) {
    yield* tokenFragment(
      u,
      r,
      w,
      yield* tokenData(u, r, undefined, "", msg !== "" ? msg : "Could not update the token.")
    )
    return
  }
  const next = decodeHf(parseJSON(res.body))
  if (next === undefined) {
    yield* tokenFragment(u, r, w, yield* tokenData(u, r, undefined, "", "Could not update the token."))
    return
  }
  let notice = "Saved the token."
  if (next.Check !== undefined) notice = describe(next)
  else if (action === "clear" && next.Source === "env") notice = "Cleared the saved token; LocalBase now uses HF_TOKEN."
  else if (action === "clear") notice = "Cleared the saved token."
  yield* tokenFragment(u, r, w, yield* tokenData(u, r, next, notice, ""))
})

const tokenFragment = (u: UI, r: Req, w: Res, token: Data) => {
  return u.render(r, w, "settings", token, "hf-token")
}

/** The name the owner gave this computer, if any, and its name without one. */
const computerNameData = Effect.fnUntraced(function* (u: UI, r: Req, notice: string, failure: string) {
  const answer = yield* u.api(r, "GET", "/_localbase/host", undefined, record).pipe(Effect.orElseSucceed(() => ({})))
  const host = record(field(answer, "host"))
  const hostName = optionalString(host.name)
  const source = str(host.nameSource)
  const name = hostName !== undefined && source === "setting" ? hostName : ""
  const fallback = u.d.computerName || (source === "system" && hostName) || computerName()
  return { Name: name, Fallback: fallback, Notice: notice, Failure: failure }
})

export const computerNameSave = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  let name = r.postFormValue("name").trim()
  if (r.postFormValue("action") === "reset") name = ""
  const saved = name === "" ? "It uses this computer's own name." : "Saved."
  const { notice, failure } = yield* u.api(r, "PUT", "/_localbase/computer-name", { name }).pipe(
    Effect.match({
      onSuccess: () => ({ notice: saved, failure: "" }),
      onFailure: (e) => ({ notice: "", failure: e.message })
    })
  )
  yield* u.fragment(w, "settings", "computer-name", yield* computerNameData(u, r, notice, failure))
})

// ---- web search

const WEB_SEARCH = "/_localbase/web-search"
type Json = Readonly<Record<string, unknown>>

const SERVICES = [
  { ID: SEARXNG, Name: "SearXNG (recommended)" },
  ...KNOWN.map((k) => ({ ID: k.id, Name: k.name })),
  { ID: OTHER, Name: "Another search service" }
]
/** The form's fields that go to the API as they are named there. */
const SEARCH_FIELDS = [
  ...["method", "query_field", "key_in", "key_name", "results_at", "url_field", "title_field", "text_field"]
]
const METHOD_NAMES = { get: "In the address", json: "As JSON", form: "As a form" }
const KEY_PLACE_NAMES = { header: "In a header", field: "In a field, like the words", none: "It needs none" }
const options = (names: Readonly<Record<string, string>>, chosen: unknown) =>
  Object.entries(names).map(([ID, Name]) => ({ ID, Name, Chosen: ID === chosen }))

/** Where a person looks after the service itself. */
const siteOf = (id: string, address: string): string => knownService(id)?.site ?? (id === SEARXNG ? address : "")

/**
 * The form for a service: the saved one, or `typed`, what was chosen or typed and isn't saved. A key that was
 * typed is never sent back. The browser keeps it in its box until it is saved.
 */
const webSearchData = Effect.fnUntraced(function* (
  u: UI,
  r: Req,
  notice: string,
  failure: string,
  typed?: Json,
  found?: unknown
) {
  const read = yield* u.api(r, "GET", WEB_SEARCH, undefined, record).pipe(
    Effect.match({
      onSuccess: (saved) => ({ saved: saved as Json, failure }),
      onFailure: (e) => ({ saved: {} as Json, failure: failure || e.message })
    })
  )
  const address = str(read.saved.address)
  // It has an address but can't be used. It must not look like a SearXNG that works.
  const unreadable = address !== "" && read.saved.service === null
  const savedId = address === "" ? "" : unreadable ? OTHER : (optionalString(read.saved.service) ?? SEARXNG)
  const id = str(typed?.service) || savedId || SEARXNG
  const known = knownService(id)
  const shape: Json = { ...(known?.shape ?? PLAIN), ...(id === savedId ? read.saved : {}), ...typed }
  const own = id === savedId ? address : (known?.address ?? "")
  const shown = typed?.address === undefined ? own : str(typed.address)
  const results = Array.isArray(found) ? found.filter(isObject) : []
  const incomplete =
    Array.isArray(found) &&
    (results.length === 0 ||
      results.some((f) => str(f.snippet) === "" || str(f.title) === URL.parse(str(f.url))?.hostname))
  return {
    Address: address,
    Unreadable: unreadable,
    Site: address === "" ? "" : siteOf(savedId, address),
    Typed: shown,
    Service: id,
    SearXNG: id === SEARXNG,
    Services: SERVICES.map((s) => ({ ...s, Chosen: s.ID === id })),
    Name: known?.name ?? "",
    Help: known?.site ?? "",
    Shape: shape,
    Methods: options(METHOD_NAMES, shape.method),
    KeyPlaces: options(KEY_PLACE_NAMES, shape.key_in),
    HasKey: id === savedId && read.saved.has_key === true,
    KeepsKey: typed?.typing === true,
    PerDay: String(typeof shape.per_day === "number" ? shape.per_day : str(shape.per_day)),
    Sent: id === savedId && typeof read.saved.sent_today === "number" ? String(read.saved.sent_today) : "",
    Found: results.map((f) => ({ Title: str(f.title), URL: str(f.url), Text: str(f.snippet) })),
    // Something may have to be put right in how it asks and answers.
    Open: incomplete || (known === undefined && read.failure !== ""),
    Notice: notice,
    Error:
      read.failure ||
      (unreadable
        ? "The saved settings of this search service can’t be read, so nobody can search. Enter them again, with the key, and save."
        : "")
  }
})

/** What saving the address did, who may search because of it, and what is left to do for that. */
const savedSearch = (a: Readonly<Record<string, unknown>>, p: Auth.Principal): string => {
  const mayGive = Auth.can(p, "access:manage")
  const maySearch = Auth.can(p, "web:search")
  const roles = Array.isArray(a.roles) ? a.roles.map(str).join(", ") : ""
  if (roles !== "") return `Saved. These roles may now search the web: ${roles}. You can change that in Admin.`
  if (a.waiting === true)
    return "Saved. Someone who manages access must let people search, in Admin or by saving this address too."
  if (a.nobody === "roles") {
    const none = "Saved, but no role may search the web yet, so nobody who signs in can."
    if (!mayGive) return `${none} Someone who manages access can allow it in Admin.`
    if (maySearch) return `${none} In Admin, open a role and tick “Search the web in Chat”.`
    return `${none} You can only give what you may do yourself, so run this on the computer that runs LocalBase:`
  }
  if (a.nobody === "sign-in") {
    const none = "Saved, but nobody who signs in may search the web yet."
    if (mayGive && maySearch)
      return `${none} In Admin, under Access, tick “Search the web in Chat” in the sign-in provider’s permissions.`
    return `${none} On the computer that runs LocalBase, run the local-base access command that set up sign-in again, with web:search added to --permissions.`
  }
  if (!maySearch) return "Saved. Some people may now search the web in a chat, but your account may not."
  return "Saved. People who may search the web can now turn it on in a chat."
}

/** What the form for a service holds, as the API takes it. */
const typedSearch = (r: Req): Record<string, unknown> => {
  const value = (name: string) => r.postFormValue(name).trim()
  const service = value("service")
  const address = value("address")
  if (service === "" || service === SEARXNG) return { service: SEARXNG, address }
  const perDay = value("per_day")
  return {
    service,
    address,
    ...Object.fromEntries(SEARCH_FIELDS.map((name) => [name, value(name)])),
    // Empty is as it was. Anything else but digits stays as it was typed, to be put right.
    ...(perDay === "" ? {} : { per_day: /^\d{1,9}$/.test(perDay) ? Number(perDay) : perDay })
  }
}

/** Shows the form for a service, or saves, tests or clears one. */
export const webSearch = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const action = r.postFormValue("action")
  if (action === "choose") {
    const service = SERVICES.find((s) => s.ID === r.postFormValue("service"))?.ID
    return yield* u.fragment(w, "settings", "web-search", yield* webSearchData(u, r, "", "", { service }))
  }
  if (action !== "save" && action !== "test" && action !== "clear") return httpError(w, "Bad Request", 400)
  const p = u.caller(r)
  const typed = typedSearch(r)
  const key = typed.service === SEARXNG ? "" : r.postFormValue("key").trim()
  // Whoever types a key wants it sent.
  if (key !== "" && typed.key_in === "none") typed.key_in = "header"
  const asked: Effect.Effect<Json, { readonly message: string }> =
    action !== "clear" && typeof typed.per_day === "string"
      ? Effect.fail({ message: PER_DAY_HELP })
      : u.api(
          r,
          "POST",
          WEB_SEARCH,
          action === "clear" ? { action } : { action, ...typed, ...(key === "" ? {} : { key }) },
          record
        )
  const { answer, notice, command, failure } = yield* asked.pipe(
    Effect.match({
      onSuccess: (a) => ({
        answer: a as Json | undefined,
        notice:
          action === "test"
            ? a.results === 0
              ? ""
              : triedSays(Number(a.results), a.service)
            : action === "save"
              ? savedSearch(a, p)
              : "Web search is off.",
        command: action === "save" && !Auth.can(p, "web:search") ? str(a.command) : "",
        failure: ""
      }),
      onFailure: (e) => ({ answer: undefined, notice: "", command: "", failure: e.message })
    })
  )
  // A test shows what it worked out, for the person to look over.
  const learnt = Object.fromEntries(
    [...SEARCH_FIELDS, "per_day"].flatMap((n) => (answer?.[n] === undefined ? [] : [[n, answer[n]]]))
  )
  const unsaved =
    action === "clear" || (action === "save" && failure === "") ? undefined : { ...typed, ...learnt, typing: true }
  const nothing = answer?.results === 0 ? triedSays(0, answer.service) : ""
  yield* u.fragment(w, "settings", "web-search", {
    ...(yield* webSearchData(u, r, notice, failure || nothing, unsaved, answer?.found)),
    Command: command
  })
})

// ---- the default chat models

const DEFAULT_SLOTS = 3

const defaultsData = Effect.fnUntraced(function* (u: UI, r: Req, notice: string, failure: string) {
  const res = yield* u.call(r, "GET", "/_localbase/default-chat-models", "", undefined)
  const st = parseJSON(res.body)
  const listed = field(st, "models")
  if (res.status !== 200 || !isObject(st) || (listed !== undefined && listed !== null && !Array.isArray(listed))) {
    const msg = apiErrorMessage(res)
    return { Error: msg !== "" ? msg : "Could not read the default chat models." }
  }
  const models = strings(listed)
  const effective = record(st.effective)
  const opts: Array<{ ID: string; Name: string }> = []
  const cat = u.d.catalog
  if (u.d.llm !== undefined) {
    for (const id of u.d.llm.config().selected.llm ?? []) {
      const s = cat?.byId(id)
      if (s !== undefined && !CatalogSpec.isDecision(s) && !CatalogSpec.isEmbedding(s)) {
        opts.push({ ID: id, Name: CatalogSpec.name(s) })
      }
    }
  }
  const slots = Array.from({ length: DEFAULT_SLOTS }, (_, i) => {
    return models[i] ?? ""
  })
  let name = str(effective.modelId)
  const s = cat?.byId(name)
  if (s !== undefined) name = CatalogSpec.name(s)
  return {
    Options: opts,
    Slots: slots,
    Effective: name,
    Reason: str(effective.reason),
    CanManage: Auth.can(u.caller(r), "models:manage"),
    Notice: notice,
    Error: failure
  }
})

/** Saves the ordered list from the card's selects. */
export const defaultModels = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const ids: Array<string> = []
  for (let i = 0; i < DEFAULT_SLOTS; i++) {
    const id = r.postFormValue("default" + i)
    if (id !== "" && !ids.includes(id)) ids.push(id)
  }
  const fragment = (notice: string, failure: string) =>
    Effect.gen(function* () {
      yield* u.render(r, w, "settings", yield* defaultsData(u, r, notice, failure), "default-models")
    })
  if (ids.length === 0) {
    yield* fragment("", "Choose a first choice.")
    return
  }
  const chosen = encodeJSON({ models: ids })
  const res = yield* u.call(r, "POST", "/_localbase/default-chat-models", "application/json", chosen)
  const msg = apiErrorMessage(res)
  if (msg !== "" || res.status !== 200) {
    yield* fragment("", msg !== "" ? msg : "Could not save the default chat models.")
    return
  }
  yield* fragment("Saved. New conversations use the first model that fits in memory now.", "")
})

// ---- the context size

const CONTEXT_SIZES = [4096, 8192, 16_384, 32_768, 65_536, 131_072, 262_144]

const contextData = Effect.fnUntraced(function* (u: UI, notice: string, failure: string) {
  const cfg = u.d.llm?.config()
  const size = cfg?.ctxMode === "explicit" ? cfg.ctxSize : 0
  const sizes = size === 0 || CONTEXT_SIZES.includes(size) ? CONTEXT_SIZES : [...CONTEXT_SIZES, size]
  return {
    Size: size,
    Sizes: [...sizes].sort((a, b) => a - b),
    Override: yield* contextOverride(u),
    Notice: notice,
    Error: failure
  }
})

/** The size the gateway was started with, which wins over the saved one; 0 when there is none. */
const contextOverride = Effect.fnUntraced(function* (u: UI) {
  const plan = u.d.llm?.plan
  const active = u.d.llm?.config().active.llm ?? ""
  if (plan === undefined || active === "") return 0
  return yield* plan.call(u.d.llm, active).pipe(
    Effect.map((p) => p.budget.process_override ?? 0),
    Effect.orElseSucceed(() => 0)
  )
})

export const contextSize = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const asked = r.postFormValue("size")
  const size = asked === "auto" ? null : parseInteger(asked)
  if (size === undefined) return httpError(w, "Bad Request", 400)
  const { notice, failure } = yield* u.api(r, "PUT", "/_localbase/context-size", { contextSize: size }).pipe(
    Effect.match({
      onSuccess: () => ({ notice: "Saved. It applies the next time a model loads.", failure: "" }),
      onFailure: (e) => ({ notice: "", failure: e.message })
    })
  )
  yield* u.render(r, w, "settings", yield* contextData(u, notice, failure), "context-size")
})

// ---- the daily update check

const updateData = Effect.fnUntraced(function* (u: UI, r: Req, notice: string, failure: string) {
  const p = u.caller(r)
  const data: Data = {
    CanManage: u.d.noAuth === true || canChange((perm) => Auth.can(p, perm)),
    Notice: notice,
    Error: failure
  }
  const res = yield* u.call(r, "GET", "/_localbase/update", "", undefined)
  const st = parseJSON(res.body)
  if (res.status !== 200 || !isObject(st)) {
    data.Unavailable = true
    return data
  }
  data.State = {
    Object: str(st.object),
    Enabled: st.enabled === true,
    Current: str(st.current),
    Latest: optionalString(st.latest),
    URL: optionalString(st.url),
    CheckedAt: optionalString(st.checkedAt),
    UpdateAvailable: st.updateAvailable === true
  }
  return data
})

export const updateCheck = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const body = { action: "set-check", enabled: r.postFormValue("enabled") === "on" }
  const failure = yield* u
    .api(r, "POST", "/_localbase/update", body)
    .pipe(Effect.match({ onSuccess: () => "", onFailure: (e) => e.message }))
  yield* u.render(r, w, "settings", { Updates: yield* updateData(u, r, "", failure) }, "update-check")
})
