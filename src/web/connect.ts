// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Connect an app: the address, a key in one tap, and each client's snippets, all from
 * src/connect, which the CLI renders too. A key goes through /_localbase/api-keys as the signed-in
 * person, so the API's rules and audit apply.
 */
import { Effect } from "effect"
import { loadAccess } from "../auth/access.ts"
import * as Auth from "../auth/auth.ts"
import { loopbackHost } from "../auth/loopback.ts"
import * as Connect from "../connect/Connect.ts"
import * as Usage from "../usage/usage.ts"
import { chatModels } from "./chat.ts"
import type { Data, UI } from "./core.ts"
import { type Req, type Res, httpError } from "./http.ts"
import { num, record, str } from "./json.ts"

/** A set of scopes a key can be created with. The first is the one tap. */
export interface ConnectPreset {
  readonly ID: string
  readonly Label: string
  readonly Detail: string
  readonly Scopes: ReadonlyArray<string>
}

export const CONNECT_PRESETS: ReadonlyArray<ConnectPreset> = [
  {
    ID: "chat",
    Label: "Chat",
    Detail: "Chat, and list models. Enough for an editor or an agent.",
    Scopes: ["inference:chat", "models:read"]
  },
  {
    ID: "chat-embeddings",
    Label: "Chat and embeddings",
    Detail: "Also embeddings, for apps that search your files.",
    Scopes: ["inference:chat", "inference:embeddings", "models:read"]
  },
  {
    ID: "inference",
    Label: "All inference",
    Detail: "Every kind of request, and list models. No administration.",
    Scopes: Auth.DEFAULT_KEY_SCOPES
  }
]

/** What a --no-auth gateway's snippets carry: clients insist on some key. */
export const NO_AUTH_KEY = "no-key-needed"

export interface ConnectModel {
  ID: string
  Name: string
  Context: number
}

/** An address as the template reads it. */
const baseView = (b: Connect.Base) => ({ Label: b.label, URL: b.url, Note: b.note })

/** A client as the template reads it, and whether it starts open. */
const clientView = (c: Connect.Client, open: boolean) => ({
  ID: c.id,
  Name: c.name,
  Group: c.group,
  Docs: c.docs,
  Note: c.note,
  Run: c.run,
  UsesContext: c.usesContext,
  Snippets: c.snippets.map((s) => ({
    Label: s.label,
    Path: s.path,
    Language: s.language,
    Text: s.text,
    Main: s.main,
    Fields: s.fields.map((f) => ({ Label: f.label, Value: f.value })),
    Status: s.status
  })),
  Open: open
})

export const connectPage = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  yield* u.render(r, w, "connect", yield* connectData(u, r, "", ""))
})

/** Creates a key with a preset's scopes, named after its app, and shows the page with it filled in. */
export const connectKey = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const id = r.postFormValue("preset")
  const preset = CONNECT_PRESETS.find((p) => p.ID === id)
  if (preset === undefined) {
    httpError(w, "Bad Request", 400)
    return
  }
  let name = r.postFormValue("name").trim()
  if (name === "") name = Connect.clients({ baseURL: "" }).find((c) => c.id === r.postFormValue("client"))?.name ?? ""
  if (name === "") name = "Connected app (" + preset.Label.toLowerCase() + ")"
  const body = { action: "create", name, scopes: preset.Scopes }
  const { secret, key, failure } = yield* u.api(r, "POST", "/_localbase/api-keys", body, record).pipe(
    Effect.match({
      onSuccess: (answer) => ({ secret: str(answer.secret), key: record(answer.key), failure: "" }),
      onFailure: (e) => ({ secret: "", key: {}, failure: e.message })
    })
  )
  const data = yield* connectData(u, r, secret, failure)
  if (secret !== "") {
    data.KeyName = name
    const id = str((key as Record<string, unknown>).id)
    // Nothing is shown to someone who can't see the answer, or while nothing is counted.
    const seen = id === "" ? undefined : yield* requestsWith(u, r, id)
    if (seen !== undefined) data.WaitingFor = id
  }
  yield* u.render(r, w, "connect", data, "connect-body")
})

/** How many requests a key has made today and yesterday, or undefined when this person can't be told. */
const requestsWith = Effect.fnUntraced(function* (u: UI, r: Req, key: string) {
  const p = u.caller(r)
  if (!Usage.canSeeAll((perm) => Auth.can(p, perm))) return undefined
  const path = "/_localbase/usage?scope=all&range=24h&principal=" + encodeURIComponent(key)
  const report = yield* u
    .api(r, "GET", path, undefined, record)
    .pipe(Effect.orElseSucceed((): Record<string, unknown> => ({})))
  return report.recording === true ? num(record(report.totals).requests) : undefined
})

/** Whether a new key's app has called yet: 204 until it has, so the page keeps asking. */
export const connectReceived = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const key = r.queryGet("key")
  const n = key === "" ? undefined : yield* requestsWith(u, r, key)
  if (n === 0) return w.writeHeader(204)
  yield* u.render(r, w, "connect", { Received: n !== undefined }, "connect-received")
})

const connectData = Effect.fnUntraced(function* (u: UI, r: Req, secret: string, failure: string) {
  const { bases, chosen: chosenBase } = yield* connectBases(u, r)
  const models = yield* connectModels(u)
  let target: Connect.Target = { baseURL: chosenBase, key: secret }
  let model = ""
  const first = models[0]
  if (first !== undefined) {
    // Only a model on the list: nothing from the URL reaches a snippet unchecked.
    const chosen = models.find((m) => m.ID === r.formValue("model")) ?? first
    model = chosen.ID
    target = { ...target, model: chosen.ID, context: chosen.Context }
  }
  if (u.d.noAuth === true && secret === "") target = { ...target, key: NO_AUTH_KEY }
  const ids = Connect.ids()
  let open = r.formValue("client")
  if (!ids.includes(open)) open = ids[0] ?? ""
  const clients = Connect.clients(target)
  const groups = Connect.GROUPS.map((label) => {
    const cs = clients.filter((c) => c.group === label).map((c) => clientView(c, c.id === open))
    return { Label: label, Clients: cs }
  })
  const p = u.caller(r)
  const data: Data = {
    Bases: bases.map(baseView),
    Base: chosenBase,
    Models: models,
    Model: model,
    Groups: groups,
    Client: ids.includes(r.formValue("client")) ? r.formValue("client") : "",
    CanCreateKey: Auth.can(p, "keys:manage") && u.d.noAuth !== true,
    StatelessResponses: true,
    Presets: CONNECT_PRESETS,
    Secret: secret,
    Error: failure,
    Unusable: Connect.UNUSABLE.map((l) => ({ Name: l.name, Why: l.why, Docs: l.docs })),
    ModelToken: Connect.MODEL_TOKEN
  }
  return data
})

/**
 * Every address an app could use, and the one to start with: the address this page is open at,
 * when it is one of them.
 */
export const connectBases = Effect.fnUntraced(function* (u: UI, r: Req) {
  const listen = u.d.listenAddr?.() ?? ""
  let origin = ""
  let edge = false
  const a = yield* Effect.result(loadAccess(u.rootDir))
  if (a._tag === "Success" && a.success !== undefined) {
    origin = a.success.origin
    edge = a.success.provider.kind === "cloudflare-access"
  }
  const bases = Connect.baseURLs(listen, origin, edge)
  const page = pageBaseURL(r)
  if (page !== "" && !bases.some((b) => b.url === page))
    bases.push({ label: "This page's address", url: page, note: "" })
  if (bases.length === 0) return { bases, chosen: "http://" + r.host + "/v1" }
  let chosen = (bases[0] as Connect.Base).url
  if (page !== "") chosen = page
  // Only an address on the list, as with the model.
  const want = r.formValue("base")
  if (bases.some((b) => b.url === want)) chosen = want
  return { bases, chosen }
})

/** The /v1 URL at the address this page is open at, or "" for a loopback name. */
const pageBaseURL = (r: Req): string => {
  let host = r.host
  const split = Connect.splitHostPort(host)
  if (split !== undefined) host = split[0]
  let bare = host
  while (bare.startsWith("[")) bare = bare.slice(1)
  while (bare.endsWith("]")) bare = bare.slice(0, -1)
  if (host === "" || loopbackHost(bare)) return ""
  const scheme = r.tls || r.header("X-Forwarded-Proto") === "https" ? "https" : "http"
  return scheme + "://" + r.host + "/v1"
}

/** The installed chat models, the default first, each with the context it runs with here. */
export const connectModels = Effect.fnUntraced(function* (u: UI) {
  const out: Array<ConnectModel> = []
  const got = yield* Effect.result(chatModels(u))
  if (got._tag === "Failure") return out
  for (const m of got.success) {
    if (!m.ready) continue
    const c: ConnectModel = { ID: m.id, Name: m.name, Context: 0 }
    const plan = u.d.llm?.plan
    if (plan !== undefined) {
      const pl = yield* Effect.result(plan.call(u.d.llm, m.id))
      if (pl._tag === "Success") c.Context = pl.success.budget.effective_context
    }
    out.push(c)
  }
  return out
})
