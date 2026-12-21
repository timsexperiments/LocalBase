// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * /v1/models (internal/gateway/infer/models.go): what the gateway routes to, per kind the active
 * model plus the selected ones and the imported LLMs, filtered to what the principal may invoke.
 */
import { Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import { can, type Principal } from "../../auth/auth.ts"
import { isDecision, isEmbedding, type Spec } from "../../catalog/spec.ts"
import type { Entry } from "../../library/library.ts"
import { importTask } from "../../models/model.ts"
import { fitJson } from "../../runtime/fit.ts"
import { configuredIds } from "../../runtime/llm.ts"
import type { ContextBudget, LLMPlan } from "../../runtime/plan.ts"
import { KINDS } from "../../store/config.ts"
import { READ_LIBRARY, ReadError } from "../../store/errors.ts"
import * as ApiError from "../httpx/errors.ts"
import { CurrentPrincipal } from "../httpx/principal.ts"
import type { Handled, Handler } from "./handler.ts"

/** One /v1/models entry, its keys in Go's field order (undefined fields are left out). */
export interface Model {
  id: string
  object: "model"
  created: number
  owned_by: string
  name?: string | undefined
  video_profile?: { mode: string; width: number; height: number; frames: number; fps: number }
  context_length?: number | undefined
  context_budget?: ContextBudget | undefined
  memory?: ReturnType<typeof fitJson> | undefined
  /** [] is kept */
  capabilities?: ReadonlyArray<{ readonly id: string; readonly source: string }> | undefined
  architecture: { input_modalities: ReadonlyArray<string>; output_modalities: ReadonlyArray<string> }
}

const DEFAULT_MODALITIES: Record<string, readonly [ReadonlyArray<string>, ReadonlyArray<string>]> = {
  llm: [["text"], ["text"]],
  stt: [["audio"], ["text"]],
  tts: [["text"], ["audio"]],
  image: [["text"], ["image"]],
  video: [["text"], ["video"]]
}

/** The permission a model of kind is invoked with. */
export const permissionFor = (kind: string, spec: Spec | undefined): string => {
  switch (kind) {
    case "llm":
      if (spec !== undefined && isEmbedding(spec)) return "inference:embeddings"
      if (spec !== undefined && isDecision(spec)) return "inference:decision"
      return "inference:chat"
    case "stt":
      return "inference:transcription"
    case "tts":
      return "inference:speech"
    case "image":
      return "inference:image"
  }
  return "inference:video"
}

const TASK_PERMISSION: Record<string, string> = {
  chat: "inference:chat",
  embeddings: "inference:embeddings",
  decision: "inference:decision"
}

const project = (
  h: Handler,
  kind: string,
  id: string,
  spec: Spec | undefined,
  runningId: string,
  runningPlan: LLMPlan | undefined
) =>
  Effect.gen(function* () {
    const problems: Array<ReadError> = []
    const mod = DEFAULT_MODALITIES[kind] ?? [[], []]
    const m: Model = {
      id,
      object: "model",
      created: 1670000000,
      owned_by: "local-base",
      name: undefined,
      context_length: undefined,
      context_budget: undefined,
      memory: undefined,
      capabilities: undefined,
      architecture: { input_modalities: mod[0], output_modalities: mod[1] }
    }
    if (spec !== undefined) {
      if (spec.videoRuntime) {
        const q = spec.videoRuntime.qualification
        m.video_profile = {
          mode: spec.videoRuntime.mode,
          width: q.maxWidth,
          height: q.maxHeight,
          frames: q.maxFrames,
          fps: q.fps
        }
      }
      if (spec.family !== "") m.name = spec.family
      m.architecture = { input_modalities: spec.inputModalities, output_modalities: spec.outputModalities }
      if (isEmbedding(spec)) m.architecture.output_modalities = ["embeddings"]
      else if (isDecision(spec)) m.architecture.output_modalities = ["decisions"]
      const resolved = yield* h.capabilities(spec)
      if (resolved.readProblem !== undefined) problems.push(resolved.readProblem)
      m.capabilities = resolved.capabilities.map((c) => ({ id: c.id, source: c.source }))
    }
    if (kind === "llm") {
      let plan = runningPlan
      if (id !== runningId) {
        const r = yield* Effect.result(h.opts.runtimes.llm.plan(id))
        plan = r._tag === "Success" ? r.success : undefined
      }
      if (plan !== undefined) {
        m.context_length = plan.budget.effective_context
        m.context_budget = plan.budget
      }
    }
    if (spec !== undefined) {
      // Leaving out the figure, not giving one without what was seen.
      const fit = yield* Effect.result(h.fit(spec))
      if (fit._tag === "Failure") problems.push(fit.failure)
      else m.memory = fitJson(fit.success)
    }
    return { model: m, problems }
  })

const importedLLMs = (h: Handler): Effect.Effect<ReadonlyArray<Entry>, unknown> => {
  const lib = h.opts.library
  if (lib === undefined) return Effect.succeed([])
  return Effect.map(lib.entries(), (entries) => entries.filter((e) => e.imported && importTask(e.model) !== ""))
}

/** ServedModels: what the gateway routes to, filtered to what p may invoke (undefined = all), or the one with id only. */
export const servedModels = (h: Handler, p: Principal | undefined, only: string) =>
  Effect.gen(function* () {
    const cfg = h.opts.runtimes.llm.config()
    const running = h.opts.runtimes.llm.running()
    const out: Array<Model> = []
    const problems: Array<ReadError> = []
    const seen = new Set<string>()
    for (const kind of KINDS) {
      const selectedConfig = kind === "video" ? (h.opts.runtimes.video?.config() ?? cfg) : cfg
      if (kind !== "llm" && (selectedConfig.selected[kind] ?? []).length === 0) continue
      for (const id of configuredIds(selectedConfig, kind)) {
        if (seen.has(id) || (only !== "" && id !== only)) continue
        const spec = h.opts.catalog.byId(id)
        if (p !== undefined && !can(p, permissionFor(kind, spec))) continue
        seen.add(id)
        const r = yield* project(h, kind, id, spec, running.modelId, running.plan)
        problems.push(...r.problems)
        out.push(r.model)
      }
    }
    const imported = yield* Effect.result(importedLLMs(h))
    if (imported._tag === "Failure") {
      problems.push(new ReadError({ step: "reading the imported models", cause: imported.failure, kind: READ_LIBRARY }))
    }
    for (const e of imported._tag === "Success" ? imported.success : []) {
      const id = e.model.id
      if (seen.has(id) || (only !== "" && id !== only)) continue
      const task = importTask(e.model)
      if (p !== undefined && !can(p, TASK_PERMISSION[task] ?? "")) continue
      seen.add(id)
      const r = yield* project(h, "llm", id, undefined, running.modelId, running.plan)
      problems.push(...r.problems)
      const m = r.model
      m.name = e.model.name === "" ? undefined : e.model.name
      if (task === "embeddings") m.architecture.output_modalities = ["embeddings"]
      else if (task === "decision") m.architecture.output_modalities = ["decisions"]
      if (e.model.capabilities.includes("vision")) m.architecture.input_modalities = ["text", "image"]
      out.push(m)
    }
    return { data: out, problems }
  })

/** The principal a listing is filtered by: none without auth. */
const principalForListing = (h: Handler) => Effect.map(CurrentPrincipal, (p) => (h.opts.noAuth ? undefined : p))

/** GET /v1/models. A client's list stays a list: what was missing is in a header and the log, not an outage. */
export const listModels = (h: Handler): Handled<never> =>
  Effect.gen(function* () {
    const { data, problems } = yield* servedModels(h, yield* principalForListing(h), "")
    const headers = yield* h.opts.reportReads(problems)
    // a map in Go: "data" sorts before "object"
    return ApiError.json(200, { data, object: "list" }, headers)
  })

/** GET /v1/models/{model}: percent-decoded, the rest of the path is the id; ids the key cannot list are 404 (#362). */
export const retrieveModel = (h: Handler): Handled<HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const path = request.url.split("?")[0] ?? ""
    const raw = path.startsWith("/v1/models/") ? path.slice("/v1/models/".length) : path
    const id = pathUnescape(raw)
    if (raw === "" || id === undefined) return yield* ApiError.routeDisabled()
    // Checked here, not by the route table's gate: an id that can't be read is answered 404 first.
    if (request.method !== "GET") return yield* ApiError.methodNotAllowed("GET")
    const { data, problems } = yield* servedModels(h, yield* principalForListing(h), id)
    const headers = yield* h.opts.reportReads(problems)
    const first = data[0]
    if (first === undefined) {
      // It might be one of the models that couldn't be read, so "not found" would be a guess.
      const p = problems.find((p) => p.kind === READ_LIBRARY)
      if (p !== undefined) {
        return yield* new ApiError.ApiError({
          status: 503,
          type: "api_error",
          code: "service_unavailable",
          message: `Could not finish ${p.step}, so this model may exist. Try again shortly.`,
          headers: { ...headers, "retry-after": "5" }
        })
      }
      return yield* ApiError.modelNotFound(id).pipe(Effect.mapError((e) => withHeaders(e, headers)))
    }
    return ApiError.json(200, first, headers)
  })

const withHeaders = (e: ApiError.ApiError, headers: Readonly<Record<string, string>>) =>
  Object.keys(headers).length === 0
    ? e
    : new ApiError.ApiError({
        status: e.status,
        type: e.type,
        code: e.code,
        message: e.message,
        param: e.param,
        headers: { ...e.headers, ...headers }
      })

/** url.PathUnescape: %XX sequences decoded as bytes (undefined for a malformed escape); `+` stays. */
export const pathUnescape = (s: string): string | undefined => {
  if (/%(?![0-9a-fA-F]{2})/.test(s)) return undefined
  const bytes: Array<number> = []
  for (let i = 0; i < s.length;) {
    if (s[i] === "%") {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16))
      i += 3
      continue
    }
    const cp = s.codePointAt(i) ?? 0
    const ch = String.fromCodePoint(cp)
    for (const b of Buffer.from(ch, "utf8")) bytes.push(b)
    i += ch.length
  }
  // Go keeps the bytes; an invalid sequence can match no model id, so U+FFFD is as good.
  return Buffer.from(bytes).toString("utf8")
}
