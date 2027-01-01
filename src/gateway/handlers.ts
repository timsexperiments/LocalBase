// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Binds each table row to its handler, behind what the row says: the method gate, the check, the audit. */
import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import type { AuthRequest } from "../auth/web.ts"
import type * as Keys from "./admin/keys/keys.ts"
import * as Models from "./admin/models/models.ts"
import type * as Records from "./admin/records/records.ts"
import { type AuditHost, audited, auditedModelRoute, auditedRoute, escapedPathOf, type Route } from "./audit.ts"
import type { Access } from "./browser/browser.ts"
import { localSessionsAPI } from "./browser/local.ts"
import type { Config } from "./config.ts"
import { authRequestOf, CurrentExchange, type Exchange } from "./exchange.ts"
import * as ApiError from "./httpx/errors.ts"
import type { Identity } from "./identity.ts"
import { transcription } from "./infer/audio.ts"
import { chat, embeddings, systemone } from "./infer/chat.ts"
import type { Handler as InferHandler } from "./infer/handler.ts"
import { imageEdit, imageGeneration } from "./infer/images.ts"
import { listModels, retrieveModel } from "./infer/models.ts"
import { speech } from "./infer/speech.ts"
import { VIDEO_JOB_ID, videoCreate, videoJob } from "./infer/videos.ts"
import { metrics } from "./metrics.ts"
import { pathUnescape } from "./mux.ts"
import { openAPI } from "./openapi.ts"
import type * as Runs from "./runs/manager.ts"
import type { Status } from "./status.ts"
import type { HandlerKey, RouteSpec } from "./table.ts"
import type { Tools } from "./tools.ts"
import type { Research } from "./research.ts"
import type { WebSearch } from "./websearch.ts"

export interface Parts {
  readonly cfg: Config
  readonly identity: Identity
  readonly status: Status
  readonly infer: InferHandler
  readonly access: Access
  readonly keys: Keys.Handler
  readonly records: Records.Handler
  readonly models: Models.Handler
  readonly tools: Tools
  readonly webSearch: WebSearch
  readonly research: Research
  readonly runs: Runs.Manager
  readonly audit: AuditHost
  /** Runs a route with the process spawner the gateway was made with. */
  readonly withSpawner: (route: Effect.Effect<HttpServerResponse.HttpServerResponse, never, any>) => Route
}

/** Answers 405, with Allow, to a method the route doesn't take. */
export const methodGate = (methods: ReadonlyArray<string>, h: Route): Route => {
  const allow = methods.join(", ")
  return Effect.flatMap(HttpServerRequest.HttpServerRequest, (req) =>
    methods.includes(req.method) ? h : Effect.succeed(ApiError.toResponse(ApiError.methodNotAllowed(allow)))
  )
}

const answerOf = <R>(e: Effect.Effect<HttpServerResponse.HttpServerResponse, ApiError.ApiError, R>) =>
  Effect.catchTag(e, "ApiError", (err) => Effect.succeed(ApiError.toResponse(err)))

/** A web handler (the browser layer's, the UI's) as a route. */
const web = (f: (r: AuthRequest, ex: Exchange | undefined) => Effect.Effect<Response>): Route =>
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const ex = yield* CurrentExchange
    const res = yield* f(authRequestOf(req, ex), ex)
    return HttpServerResponse.fromWeb(res, { raw: true })
  })

/** /v1/videos/{job_id}[/content|/cancel]: an id of another shape is an unmatched route. */
const videoJobRoute = ({ identity, infer }: Parts, action: "status" | "content" | "cancel"): Route =>
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const segment = escapedPathOf(req.url).split("/")[3] ?? ""
    const id = pathUnescape(segment) ?? segment
    if (!VIDEO_JOB_ID.test(id)) return yield* identity.unmatched
    return yield* identity.guard("inference:video", answerOf(videoJob(infer, action, id)))
  })

const handlers = (p: Parts): Record<HandlerKey, Route> => {
  const { cfg, identity, status, infer, access, keys, records } = p
  // models and runs are assigned after the table is bound, so they are read when a request runs.
  const models = (f: (h: Models.Handler) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, any>) =>
    p.withSpawner(Effect.suspend(() => f(p.models)))
  return {
    health: status.health,
    ready: status.ready,
    instance: status.instance,
    defaultModel: status.defaultModel,
    modelContext: p.withSpawner(status.modelContext),
    openAPI,
    metrics,
    uiAccess: web((r) => access.uiAccess(r)),
    ui: cfg.ui === undefined ? identity.unmatched : web((r, ex) => cfg.ui!(r, ex?.tls ?? false)),
    unmatched: identity.unmatched,
    listModels: answerOf(listModels(infer)),
    retrieveModel: answerOf(retrieveModel(infer)),
    responses: answerOf(chat(infer, true)),
    chat: answerOf(chat(infer)),
    embeddings: answerOf(embeddings(infer)),
    decisions: answerOf(systemone(infer, true)),
    systemone: answerOf(systemone(infer)),
    transcription: answerOf(transcription(infer)),
    speech: answerOf(speech(infer)),
    imageGeneration: answerOf(imageGeneration(infer)),
    imageEdit: answerOf(imageEdit(infer)),
    videoCreate: answerOf(videoCreate(infer)),
    videoStatus: videoJobRoute(p, "status"),
    videoContent: videoJobRoute(p, "content"),
    videoCancel: videoJobRoute(p, "cancel"),
    runsList: Effect.suspend(() => p.runs.list),
    runsRoute: Effect.suspend(() => p.runs.route),
    host: records.hostAPI,
    computerName: records.computerNameAPI,
    usage: records.usageAPI,
    update: records.updateAPI,
    voices: records.voicesAPI,
    tools: p.tools.collection,
    toolsReady: p.tools.ready,
    toolServer: p.tools.one,
    toolRefresh: p.tools.refresh,
    toolChoice: p.tools.choose,
    toolCall: p.tools.call,
    webSearch: p.webSearch.setup,
    webSearchQuery: p.webSearch.query,
    webSearchPage: p.webSearch.page,
    research: p.research.collection,
    researchOne: p.research.one,
    researchStart: p.research.start,
    researchFinish: p.research.finish,
    researchStop: p.research.stop,
    researchDelivered: p.research.delivered,
    accessManagement: keys.accessManagement,
    apiKeys: keys.apiKeys,
    hfToken: keys.hfToken,
    localSessions: web((r) => localSessionsAPI(access, r)),
    placementState: models(Models.placementRuntimeState),
    modelMetadata: models(Models.modelMetadata),
    modelRoute: models(Models.modelMetadata),
    backends: models(Models.backendsAPI),
    modelBackend: models(Models.modelBackendAPI),
    modelManagement: models(Models.modelManagementAPI),
    contextSize: models(Models.contextSizeAPI),
    defaultChatModels: models(Models.defaultChatModelsAPI),
    modelDiscovery: models(Models.modelDiscoveryAPI),
    modelImports: models(Models.modelImportsAPI),
    authProfiles: models(Models.authProfilesAPI)
  }
}

/** The route of each table row, as the mux registers it. */
export const bindRoutes = (parts: Parts) => {
  const byKey = handlers(parts)
  return (rt: RouteSpec): Route => {
    let h = byKey[rt.handler]
    if (rt.methods !== undefined) h = methodGate(rt.methods, h)
    if (typeof rt.access === "object" && "require" in rt.access) {
      const need = rt.access.require
      const inner = h
      h =
        typeof need === "string"
          ? parts.identity.guard(need, inner)
          : Effect.flatMap(HttpServerRequest.HttpServerRequest, (req) =>
              parts.identity.guard(need(req.method, escapedPathOf(req.url)), inner)
            )
    }
    if (rt.handler === "modelRoute") return auditedModelRoute(parts.audit)(h)
    if (rt.audit === undefined) return h
    return rt.describe === undefined
      ? audited(parts.audit, rt.audit, rt.byOperation)(h)
      : auditedRoute(parts.audit, rt.audit, rt.describe, rt.byOperation)(h)
  }
}
