// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * /_localbase/models/{id}/placement and /_localbase/placement-state. GET (models:read) shows the stored
 * choice, the split the loaded model runs with, and what the next load would do; PUT and DELETE
 * (models:manage) change the stored choice, which applies on the next load. The runtime is never restarted
 * here, and a change is refused while the model is loading.
 */
import { Effect, Result } from "effect"
import { HttpServerRequest, type HttpServerResponse } from "effect/http"
import type { ChildProcessSpawner } from "effect/process"
import { can } from "../../../auth/auth.ts"
import { clearPlacement, type Placement, setPlacement } from "../../../library/placementChange.ts"
import { AUTO, PlacementError, planJSON, type Request } from "../../../placement/placement.ts"
import { Refused, type Unavailable } from "../../../shared/refusal.ts"
import type { LLMPlan } from "../../../runtime/plan.ts"
import type { Config } from "../../../store/config.ts"
import * as ApiError from "../../httpx/errors.ts"
import { utf8Text } from "../../httpx/encode.ts"
import { instanceTokenMatches } from "../../httpx/instance.ts"
import { unmarshalFields } from "./decode.ts"
import type { Handler } from "./handler.ts"
import { Reply, sorted, sortedDeep } from "./json.ts"
import { readUpTo } from "./management.ts"
import { rfc3339Local } from "../../../shared/time.ts"

type Req = HttpServerRequest.HttpServerRequest
type Response = HttpServerResponse.HttpServerResponse

/** The plan's split, with when it was planned and the context size. */
export const placementJSON = (plan: LLMPlan): Record<string, unknown> => {
  const p = plan.placement
  const m = sortedDeep(p === undefined ? {} : JSON.parse(JSON.stringify(planJSON(p)))) as Record<string, unknown> // a decoded object
  m["plannedAt"] = rfc3339Local(plan.placedAt)
  m["contextSize"] = plan.ctxSize
  return sorted(m)
}

const requestJson = (r: Request) => ({
  mode: r.mode,
  ...(r.cpuMoeLayers !== undefined ? { cpuMoeLayers: r.cpuMoeLayers } : {}),
  ...(r.gpuLayers !== undefined ? { gpuLayers: r.gpuLayers } : {})
})

const sameRequest = (a: Request, b: Request): boolean => {
  const eq = (x: number | undefined, y: number | undefined) => (x === undefined) === (y === undefined) && x === y
  const ma = a.mode === "" ? AUTO : a.mode
  const mb = b.mode === "" ? AUTO : b.mode
  return ma === mb && eq(a.cpuMoeLayers, b.cpuMoeLayers) && eq(a.gpuLayers, b.gpuLayers)
}

/**
 * The loaded model's next load would differ from how it was loaded, by another placement or another
 * configured context ceiling. The placement page and the CLI both get this one answer.
 */
export const pendingNextLoad = (plan: LLMPlan, req: Request, cfg: Config): boolean =>
  !sameRequest(plan.placementRequest ?? { mode: "" }, req) || plan.budget.configured_ceiling !== cfg.ctxSize

/** placementState: the stored choice, the loaded split and the next load's split. */
const placementState = (h: Handler, reply: Reply, placement: Placement, id: string) =>
  Effect.gen(function* () {
    const req = yield* placement.request(id)
    const cfg = h.llm.config()
    const out: Record<string, unknown> = {
      model: id,
      requested: sorted({
        mode: req.mode,
        cpuMoeLayers: req.cpuMoeLayers ?? null,
        gpuLayers: req.gpuLayers ?? null,
        contextSize: cfg.ctxSize,
        contextMode: cfg.ctxMode,
        contextScope: "all models"
      }),
      loaded: false,
      resolved: null,
      pendingNextLoad: false
    }
    const plan = h.llm.loadedPlacement(id)
    if (plan !== undefined && plan.placement !== undefined) {
      out["loaded"] = true
      out["resolved"] = placementJSON(plan)
      out["pendingNextLoad"] = pendingNextLoad(plan, req, cfg)
    }
    const next = yield* Effect.result(h.llm.previewPlacement(id, req))
    if (Result.isSuccess(next) && next.success.placement !== undefined) {
      const pj = placementJSON(next.success)
      delete pj["plannedAt"] // a preview, not a load
      out["next"] = pj
    } else if (Result.isFailure(next) && next.failure instanceof PlacementError) {
      out["nextError"] = { code: next.failure.code, message: next.failure.message }
    }
    return reply.json(200, sorted(out))
  })

/** The PUT body; undefined when it doesn't decode. */
const placementBody = (text: string) => {
  const v = unmarshalFields(text, { mode: "string", cpuMoeLayers: "int", gpuLayers: "int", contextSize: "int" })
  if (v === undefined) return undefined
  const int = (k: string): number | undefined => {
    const x = v[k]
    return typeof x === "number" ? x : undefined
  }
  return {
    mode: typeof v["mode"] === "string" ? v["mode"] : "",
    cpuMoeLayers: int("cpuMoeLayers"),
    gpuLayers: int("gpuLayers"),
    contextSize: int("contextSize")
  }
}

/** placementAPI: /_localbase/models/{id}/placement. */
export const placementAPI = (
  h: Handler,
  id: string
): Effect.Effect<Response, never, Req | ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const r = yield* HttpServerRequest.HttpServerRequest
    const reply = new Reply().set("Cache-Control", "no-store")
    const placement = h.opts.placement
    if (placement === undefined) return reply.error(ApiError.routeDisabled())
    const known = yield* Effect.result(h.llm.resolve(id))
    if (Result.isFailure(known)) return reply.error(ApiError.modelNotFound(id))
    if (r.method === "GET") return yield* placementState(h, reply, placement, id)
    if (r.method !== "PUT" && r.method !== "DELETE") {
      // Checked here, not by the route table's gate: the method allowed depends on the path below the route.
      return reply.error(ApiError.methodNotAllowed("GET, PUT, DELETE"))
    }
    if (!can(yield* h.caller, "models:manage")) return reply.error(yield* ApiError.forbiddenHere)
    const actor = yield* h.actor
    let change: Effect.Effect<void, Refused | Unavailable, ChildProcessSpawner.ChildProcessSpawner>
    if (r.method === "DELETE") change = clearPlacement(h.management, placement, id, actor)
    else {
      const body = yield* readUpTo(4096)
      const parsed = body === undefined || body.length > 4096 ? undefined : placementBody(utf8Text(body))
      if (parsed === undefined) {
        return reply.error(
          ApiError.badRequest(
            `Send {"mode": "auto"|"gpu"|"cpu"|"custom", "cpuMoeLayers"?, "gpuLayers"?, "contextSize"?}.`
          )
        )
      }
      change = setPlacement(h.management, placement, id, parsed, actor)
    }
    const changed = yield* Effect.result(change)
    if (Result.isSuccess(changed)) return yield* placementState(h, reply, placement, id)
    const err = changed.failure
    return err instanceof Refused ? reply.refused(err) : reply.error(ApiError.serviceUnavailable(err.service))
  })

/**
 * placementRuntimeState: tells the local CLI, behind the instance token, whether a model is loading,
 * the split it was loaded with, and whether its next load would differ.
 */
export const placementRuntimeState = (h: Handler): Effect.Effect<Response, never, Req> =>
  Effect.gen(function* () {
    const r = yield* HttpServerRequest.HttpServerRequest
    const reply = new Reply()
    if (!instanceTokenMatches(h.opts.root.instance, r.headers)) return reply.empty(404)
    const id = new URL(r.url, "http://localhost").searchParams.get("model") ?? ""
    const out: Record<string, unknown> = { loading: h.llm.loading(id), loaded: false }
    const plan = h.llm.loadedPlacement(id)
    if (plan !== undefined && plan.placement !== undefined) {
      out["loaded"] = true
      out["resolved"] = placementJSON(plan)
      const loaded = plan.placementRequest ?? { mode: "" }
      out["loadedRequest"] = requestJson({ ...loaded, mode: loaded.mode === "" ? AUTO : loaded.mode })
      const stored = h.opts.placement !== undefined ? yield* h.opts.placement.request(id) : { mode: AUTO }
      out["pendingNextLoad"] = pendingNextLoad(plan, stored, h.llm.config())
    }
    return reply.json(200, sorted(out))
  })
