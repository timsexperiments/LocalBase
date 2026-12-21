// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Settings (settingspage.go, defaults.go, updatecheck.go): the account, the Hugging Face token,
 * the computer's name, the default chat models and the daily update check. Every read and change
 * goes through the API as the signed-in person.
 */
import { Effect } from "effect"
import * as Auth from "../auth/auth.ts"
import * as CatalogSpec from "../catalog/spec.ts"
import { canChange } from "../usage/usage.ts"
import { type Data, type UI, apiError, goJSON, objectField, parseJSON } from "./core.ts"
import { computerName } from "./funcs.ts"
import { type Req, type Res, httpError } from "./http.ts"

/** What each permission lets a person do, in order. */
const PERMISSION_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["inference:chat", "Chat"],
  ["inference:image", "Create images"],
  ["inference:video", "Create video"],
  ["inference:speech", "Create speech"],
  ["inference:transcription", "Transcribe audio"],
  ["inference:embeddings", "Embeddings"],
  ["inference:decision", "Decisions"],
  ["models:read", "See models"],
  ["models:manage", "Manage models"],
  ["keys:read", "See API keys"],
  ["keys:manage", "Manage API keys"],
  ["access:read", "See access"],
  ["access:manage", "Manage access"],
  ["sessions:read", "See sessions"],
  ["sessions:revoke", "Sign out sessions"]
]

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)

/** The API's token status, with Go's field names (never the token itself). */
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
  const o = objectField(v, undefined)
  if (o === undefined) return undefined
  const c = objectField(o, "check")
  return {
    Configured: o.configured === true,
    Source: str(o.source),
    EnvAvailable: o.envAvailable === true,
    Check:
      c === undefined
        ? undefined
        : { State: str(c.state) ?? "", Name: str(c.name), Role: str(c.role), Message: str(c.message) ?? "" }
  }
}

/** describe is TS describeCheck. */
const describe = (s: HfStatus): string => {
  const c = s.Check
  if (c === undefined) return ""
  if (c.State === "invalid") return "Hugging Face rejected this token. Save a fresh one."
  if (c.State === "unreachable") return c.Message
  const who = c.Name !== undefined && c.Name !== "" ? " for " + c.Name : ""
  const role = c.Role !== undefined && c.Role !== "" ? ` (${c.Role} access)` : ""
  return "Hugging Face accepted the token" + who + role + "."
}

export const settings = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const p = u.caller(r)
    const can = PERMISSION_LABELS.filter(([id]) => Auth.can(p, id)).map(([, label]) => label)
    const data: Data = { Can: can.join(" · ") }
    if (Auth.can(p, "models:manage")) {
      data.Token = yield* tokenData(u, r, undefined, "", "")
      data.ComputerName = yield* computerNameData(u, r, "", "")
    }
    if (Auth.can(p, "models:read") && u.d.llm !== undefined) data.Defaults = yield* defaultsData(u, r, "", "")
    if (Auth.can(p, "models:read")) data.Updates = yield* updateData(u, r, "", "")
    yield* u.render(r, w, "settings", data)
  })

/** tokenData reads the status (unless given) for the token card. */
const tokenData = (u: UI, r: Req, status: HfStatus | undefined, notice: string, failure: string) =>
  Effect.gen(function* () {
    let s = status
    if (s === undefined) {
      const res = yield* u.call(r, "GET", "/_localbase/hf-token", "", undefined)
      const msg = apiError(res)
      if (msg !== "" || res.status !== 200) return { Error: msg !== "" ? msg : "Could not read the token status." }
      const p = parseJSON(res.body)
      s = p.ok ? decodeHf(p.value) : undefined
      if (s === undefined) return { Error: "Could not read the token status." }
    }
    return { Status: s, Source: s.Source ?? "", Notice: notice, Error: failure }
  })

/** hfToken saves, checks or clears the token. */
export const hfToken = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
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
    const res = yield* u.call(
      r,
      "POST",
      "/_localbase/hf-token",
      "application/json",
      new TextEncoder().encode(goJSON(body))
    )
    const msg = apiError(res)
    if (msg !== "" || res.status !== 200) {
      yield* tokenFragment(
        u,
        r,
        w,
        yield* tokenData(u, r, undefined, "", msg !== "" ? msg : "Could not update the token.")
      )
      return
    }
    const p = parseJSON(res.body)
    const next = p.ok ? decodeHf(p.value) : undefined
    if (next === undefined) {
      yield* tokenFragment(u, r, w, yield* tokenData(u, r, undefined, "", "Could not update the token."))
      return
    }
    let notice = "Saved the token."
    if (next.Check !== undefined) notice = describe(next)
    else if (action === "clear" && next.Source === "env")
      notice = "Cleared the saved token; LocalBase now uses HF_TOKEN."
    else if (action === "clear") notice = "Cleared the saved token."
    yield* tokenFragment(u, r, w, yield* tokenData(u, r, next, notice, ""))
  })

const tokenFragment = (u: UI, r: Req, w: Res, token: Data) => {
  r.headers.set("HX-Request", "true")
  r.headers.set("HX-Target", "hf-token")
  return u.render(r, w, "settings", token)
}

/** computerNameData: the name the owner gave this computer, if any, and its name without one. */
const computerNameData = (u: UI, r: Req, notice: string, failure: string) =>
  Effect.gen(function* () {
    const res = yield* u.apiCall(r, "GET", "/_localbase/host", undefined, (v) => objectField(v, undefined))
    const host = objectField(res.value, "host") ?? {}
    const hostName = str(host.name)
    const source = str(host.nameSource) ?? ""
    const name = hostName !== undefined && source === "setting" ? hostName : ""
    let fallback = computerName()
    if (hostName !== undefined && source === "system" && (process.env.LOCALBASE_COMPUTER_NAME ?? "").trim() === "") {
      fallback = hostName
    }
    return { Name: name, Fallback: fallback, Notice: notice, Failure: failure }
  })

/** computerNameSave saves or resets the name shown for this computer. */
export const computerNameSave = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    let name = r.postFormValue("name").trim()
    if (r.postFormValue("action") === "reset") name = ""
    let notice = name === "" ? "It uses this computer's own name." : "Saved."
    let failure = ""
    const res = yield* u.apiCall(r, "PUT", "/_localbase/computer-name", { name }, (v) => ({ v }))
    if (res.msg !== "") {
      notice = ""
      failure = res.msg
    }
    yield* u.fragment(r, w, "settings", "computer-name", yield* computerNameData(u, r, notice, failure))
  })

// ---- the default chat models (defaults.go)

const DEFAULT_SLOTS = 3

export const defaultsData = (u: UI, r: Req, notice: string, failure: string) =>
  Effect.gen(function* () {
    const res = yield* u.call(r, "GET", "/_localbase/default-chat-models", "", undefined)
    const p = parseJSON(res.body)
    const st = p.ok ? objectField(p.value, undefined) : undefined
    const models = st !== undefined && Array.isArray(st.models) ? st.models : undefined
    if (
      res.status !== 200 ||
      st === undefined ||
      (st.models !== undefined && st.models !== null && models === undefined)
    ) {
      const msg = apiError(res)
      return { Error: msg !== "" ? msg : "Could not read the default chat models." }
    }
    const effective = objectField(st, "effective") ?? {}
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
      const m = models?.[i]
      return typeof m === "string" ? m : ""
    })
    let name = str(effective.modelId) ?? ""
    const s = cat?.byId(name)
    if (s !== undefined) name = CatalogSpec.name(s)
    return {
      Options: opts.length === 0 ? undefined : opts,
      Slots: slots,
      Effective: name,
      Reason: str(effective.reason) ?? "",
      CanManage: Auth.can(u.caller(r), "models:manage"),
      Notice: notice,
      Error: failure
    }
  })

/** defaultModels saves the ordered list from the card's selects. */
export const defaultModels = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const ids: Array<string> = []
    for (let i = 0; i < DEFAULT_SLOTS; i++) {
      const id = r.postFormValue("default" + i)
      if (id !== "" && !ids.includes(id)) ids.push(id)
    }
    const fragment = (notice: string, failure: string) =>
      Effect.gen(function* () {
        r.headers.set("HX-Request", "true")
        r.headers.set("HX-Target", "default-models")
        yield* u.render(r, w, "settings", yield* defaultsData(u, r, notice, failure))
      })
    if (ids.length === 0) {
      yield* fragment("", "Choose a first choice.")
      return
    }
    const res = yield* u.call(
      r,
      "POST",
      "/_localbase/default-chat-models",
      "application/json",
      new TextEncoder().encode(goJSON({ models: ids }))
    )
    const msg = apiError(res)
    if (msg !== "" || res.status !== 200) {
      yield* fragment("", msg !== "" ? msg : "Could not save the default chat models.")
      return
    }
    yield* fragment("Saved. New conversations use the first model that fits in memory now.", "")
  })

// ---- the daily update check (updatecheck.go)

export const updateData = (u: UI, r: Req, notice: string, failure: string) =>
  Effect.gen(function* () {
    const p = u.caller(r)
    const data: Data = {
      CanManage: u.d.noAuth === true || canChange((perm) => Auth.can(p, perm)),
      Notice: notice,
      Error: failure
    }
    const res = yield* u.call(r, "GET", "/_localbase/update", "", undefined)
    const parsed = parseJSON(res.body)
    const st = parsed.ok ? objectField(parsed.value, undefined) : undefined
    if (res.status !== 200 || st === undefined) {
      data.Unavailable = true
      return data
    }
    data.State = {
      Object: str(st.object) ?? "",
      Enabled: st.enabled === true,
      Current: str(st.current) ?? "",
      Latest: str(st.latest),
      URL: str(st.url),
      CheckedAt: str(st.checkedAt),
      UpdateAvailable: st.updateAvailable === true
    }
    return data
  })

export const updateCheck = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const body = { action: "set-check", enabled: r.postFormValue("enabled") === "on" }
    const res = yield* u.apiCall(r, "POST", "/_localbase/update", body)
    r.headers.set("HX-Request", "true")
    r.headers.set("HX-Target", "update-check")
    yield* u.render(r, w, "settings", { Updates: yield* updateData(u, r, "", res.msg) })
  })
