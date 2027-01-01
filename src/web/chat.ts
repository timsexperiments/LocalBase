// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Chat: the page, with the person's chat models as a JSON data block; static/js/chat.js
 * streams replies through /app/api as the signed-in person. Conversations stay in the browser.
 */
import { join } from "node:path"
import { Effect, Result } from "effect"
import * as Auth from "../auth/auth.ts"
import * as CatalogSpec from "../catalog/spec.ts"
import { chatCandidates } from "../library/chatCandidates.ts"
import type { Entry, Library } from "../library/library.ts"
import { can, capabilitiesFor } from "../runtime/capabilities.ts"
import { managesRoles } from "./adminState.ts"
import type { DefaultChoice } from "../runtime/llm.ts"
import type { LLMView, UI } from "./core.ts"
import type { Req, Res } from "./http.ts"
import { installedBytes } from "./models.ts"
import { isObject } from "../shared/guards.ts"
import { WEB_SEARCH_KEY } from "../store/settings.ts"
import { hasToolServers } from "../store/tools.ts"
import { downloading } from "./welcome.ts"

interface ChatModel {
  readonly id: string
  readonly name: string
  readonly ready: boolean
  readonly default: boolean
  readonly vision: boolean
  readonly inputs: ReadonlyArray<string>
  /** undefined when it isn't known yet */
  readonly tools: boolean | undefined
  /** It can answer with or without thinking first. */
  readonly thinks: boolean
  readonly context: number
}

/** A model for the page's JSON; an unknown context is left out. */
const chatModelJSON = (m: ChatModel) => ({
  ...m,
  thinks: m.thinks || undefined,
  context: m.context === 0 ? undefined : m.context
})

const defaultChoiceJSON = (c: DefaultChoice | undefined) => {
  return { modelId: c?.modelId ?? "", preferredModelId: c?.preferred ?? "", reason: c?.reason || undefined }
}

/** The selected chat models, ready ones first and the default first among them. */
export const chatModels = Effect.fnUntraced(function* (u: UI) {
  const llm = u.d.llm
  const cat = u.d.catalog
  if (llm === undefined || cat === undefined) return [] as Array<ChatModel>
  const cfg = llm.config()
  const def = yield* llm.defaultModel(true)
  const cands = yield* chatCandidates(cfg, cat, join(u.rootDir, "models", "llm"), u.d.library)
  const out: Array<ChatModel> = []
  for (const c of cands) {
    const s = c.spec
    if (s === undefined) continue
    const caps = yield* capabilitiesFor(u.d.store, cat, s, join(u.rootDir, "models", s.kind))
    const inputs = [...caps.inputModalities]
    out.push({
      id: c.id,
      name: CatalogSpec.name(s),
      ready: c.ready,
      default: c.id === def.modelId,
      context: (yield* replyContext(llm, c.id, c.ready)) || (s.contextWindowTokens ?? 0),
      inputs,
      vision: inputs.includes("image"),
      tools: can(caps, "tool-calling"),
      thinks: caps.switchesThinking
    })
  }
  for (const c of cands)
    if (c.entry !== undefined) out.push(yield* importedChatModel(llm, u.d.library!, c.entry, c.ready))
  const rank = (m: ChatModel) => (m.ready && m.default ? 0 : m.ready ? 1 : 2)
  return out.sort((a, b) => rank(a) - rank(b))
})

/** A reply's share of the context the engine is started with, which can be far less than the model allows, or 0. */
const replyContext = Effect.fnUntraced(function* (llm: LLMView, id: string, ready: boolean) {
  const running = llm.running()
  let plan = running.modelId === id ? running.plan : undefined
  if (plan === undefined && ready && llm.plan !== undefined) {
    const planned = yield* Effect.result(llm.plan(id))
    if (Result.isSuccess(planned)) plan = planned.success
  }
  return plan?.budget.effective_context ?? 0
})

const importedChatModel = Effect.fnUntraced(function* (llm: LLMView, library: Library, e: Entry, ready: boolean) {
  const caps = yield* library.capabilities(e)
  const inputs = [...caps.inputModalities]
  const model: ChatModel = {
    id: e.model.id,
    name: e.model.name === "" ? e.model.id : e.model.name,
    inputs,
    tools: can(caps, "tool-calling"),
    thinks: caps.switchesThinking,
    ready,
    default: false,
    vision: inputs.includes("image"),
    context: yield* replyContext(llm, e.model.id, ready)
  }
  return model
})

/** The installed, selected transcription model dictation uses. */
const dictationModel = (u: UI): string => {
  const llm = u.d.llm
  if (llm === undefined) return ""
  const cfg = llm.config()
  const ids = [...(cfg.selected.stt ?? [])]
  const a = cfg.active.stt ?? ""
  if (a !== "") ids.unshift(a)
  for (const id of ids) {
    const s = u.d.catalog?.byId(id)
    if (s !== undefined && s.kind === "stt" && installedBytes(u, s) > 0) return id
  }
  return ""
}

/** The effective default chat model for a new conversation. */
export const chatDefault = Effect.fnUntraced(function* (u: UI, _r: Req, w: Res) {
  const c = u.d.llm === undefined ? undefined : yield* u.d.llm.defaultModel(true)
  w.headers.set("Content-Type", "application/json")
  w.write(JSON.stringify(defaultChoiceJSON(c)) + "\n")
})

/**
 * Whether this person can search the web here: "ready", "denied" or "unset". For one who can do something
 * about it: "manage" can set it up, and "denied-role" and "unset-role" are told what adds the permission to their role.
 */
const webState = Effect.fnUntraced(function* (u: UI, r: Req) {
  const p = u.caller(r)
  const address = yield* (u.d.store?.setting(WEB_SEARCH_KEY) ?? Effect.succeed(undefined)).pipe(
    Effect.orElseSucceed(() => undefined)
  )
  const role = (yield* managesRoles(u.d.store, p)) ? "-role" : ""
  if (address) return Auth.can(p, "web:search") ? "ready" : "denied" + role
  return Auth.can(p, "system:manage") ? "manage" : "unset" + role
})

/** Whether this person has tools of their own here: "ready", "none" yet, or "denied". */
const ownToolsState = Effect.fnUntraced(function* (u: UI, r: Req) {
  const p = u.caller(r)
  if (!Auth.can(p, "tools:manage") || p === undefined || u.d.store === undefined) return "denied"
  const has = yield* hasToolServers(u.d.store.sql, Auth.ownerId(p)).pipe(Effect.orElseSucceed(() => false))
  return has ? "ready" : "none"
})

/** Whether the gateway holds research of this person's that no chat has yet, which Chat then looks for a chat of. */
const hasResearch = (u: UI, r: Req) =>
  u
    .api(r, "GET", "/_localbase/research", undefined, (v) =>
      isObject(v) && Array.isArray(v["data"])
        ? v["data"].some((r) => isObject(r) && r["delivered"] !== true)
        : undefined
    )
    .pipe(Effect.orElseSucceed(() => false))

export const chat = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const p = u.caller(r)
  const got = yield* Effect.result(chatModels(u))
  const models = Result.isSuccess(got) ? got.success : []
  const ready = models.filter((m) => m.ready).length
  const perms = ["inference:image", "inference:video", "inference:speech"].filter((perm) => Auth.can(p, perm))
  const def = u.d.llm === undefined ? undefined : yield* u.d.llm.defaultModel(false)
  const web = yield* webState(u, r)
  yield* u.render(r, w, "chat", {
    PermissionsJSON: perms,
    DefaultJSON: defaultChoiceJSON(def),
    Web: web,
    HasResearch: web === "ready" && (yield* hasResearch(u, r)),
    OwnTools: yield* ownToolsState(u, r),
    ModelsJSON: models.map(chatModelJSON),
    Ready: ready,
    FirstChat: r.queryGet("ready") === "1",
    Downloading: ready === 0 && (yield* downloading(u, r)) !== "",
    CanChat: Auth.can(p, "inference:chat"),
    CanManage: Auth.can(p, "models:manage"),
    CanDictate: Auth.can(p, "inference:transcription"),
    DictationModel: dictationModel(u)
  })
})
