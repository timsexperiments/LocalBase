// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Health, readiness and the routes the local CLI reads behind the instance token. */
import { Effect, Option } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import type { ChildProcessSpawner } from "effect/process"
import { marshalSorted } from "../shared/json.ts"
import { defaultLlmList, KINDS } from "../store/config.ts"
import { Version } from "../version/version.ts"
import type { Route } from "./audit.ts"
import type { Config } from "./config.ts"
import { headersOf } from "./exchange.ts"
import { instanceTokenMatches } from "./httpx/instance.ts"

/** JSON with keys sorted at every level. */
const sortedJSON = (status: number, v: unknown) =>
  HttpServerResponse.text(marshalSorted(v), { status, contentType: "application/json; charset=utf-8" })

const bare = (status: number) => HttpServerResponse.empty({ status })

export class Status {
  private readonly started = Date.now()
  stopping = false

  constructor(private readonly cfg: Config) {}

  /** One runtime's configuration, lifecycle state and whether a request could enter its queue now. */
  modality(kind: string): { readonly configured: boolean; readonly state: string; readonly admits: boolean } {
    if (kind === "llm") {
      const snap = this.cfg.llm.snapshot()
      const configured = snap.state !== "disabled"
      return { configured, state: snap.state, admits: configured && snap.accepting && snap.waiting < snap.capacity }
    }
    const cfg = this.cfg.llm.config()
    if ((cfg.selected[kind] ?? []).length === 0 || (cfg.active[kind] ?? "") === "") {
      return { configured: false, state: "disabled", admits: false }
    }
    const services = { stt: this.cfg.stt, tts: this.cfg.tts, image: this.cfg.image, video: this.cfg.video }
    const svc = services[kind as keyof typeof services]
    if (svc === undefined) return { configured: true, state: "idle", admits: false } // --no-x admits nothing
    const snap = svc.snapshot()
    return { configured: true, state: snap.state, admits: snap.accepting && snap.waiting < snap.capacity }
  }

  /** Whether some modality admits requests and the gateway is not stopping. */
  isReady(): boolean {
    return !this.stopping && KINDS.some((k) => this.modality(k).admits)
  }

  readonly health: Route = Effect.gen({ self: this }, function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const modalities: Record<string, unknown> = {}
    for (const kind of KINDS) {
      const m = this.modality(kind)
      modalities[kind] = { configured: m.configured, state: m.state }
    }
    const status = this.stopping ? 503 : 200
    if (req.method === "HEAD") {
      return HttpServerResponse.empty({ status, headers: { "content-type": "application/json; charset=utf-8" } })
    }
    return sortedJSON(status, {
      status: this.stopping ? "error" : "ok",
      version: Version,
      uptimeSeconds: Math.floor((Date.now() - this.started) / 1000),
      modalities,
      ...(this.stopping ? { error: "gateway_stopping" } : {})
    })
  })

  readonly ready: Route = Effect.gen({ self: this }, function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const admitting = KINDS.filter((k) => this.modality(k).admits)
    const unready = this.stopping ? "gateway_stopping" : admitting.length === 0 ? "no_request_admission" : undefined
    const status = unready === undefined ? 200 : 503
    if (unready === undefined && this.cfg.onReady !== undefined) yield* this.cfg.onReady
    if (req.method === "HEAD") return bare(status)
    return sortedJSON(
      status,
      unready === undefined
        ? { status: "ready", reason: "request_admission_available", modalities: admitting }
        : { status: "unready", reason: unready, modalities: [] }
    )
  })

  /** Proves this gateway's identity to a CLI that knows the instance token from the lock record. */
  readonly instance: Route = Effect.gen({ self: this }, function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const o = this.cfg.root?.instance
    if (o === undefined || !instanceTokenMatches(o, headersOf(req))) return bare(404)
    const outages = this.cfg.logOutages?.() ?? []
    return sortedJSON(200, {
      instanceId: o.instanceId,
      rootHash: o.rootHash,
      ...(outages.length > 0 ? { logOutages: outages } : {})
    })
  })

  /** The effective default chat model, for the local CLI's status. */
  readonly defaultModel: Route = Effect.gen({ self: this }, function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    if (!instanceTokenMatches(this.cfg.root?.instance, headersOf(req))) return bare(404)
    const c = yield* this.cfg.llm.defaultModel(false)
    return sortedJSON(200, {
      modelId: c.modelId,
      preferredModelId: c.preferred,
      reason: c.reason,
      defaults: defaultLlmList(this.cfg.llm.config())
    })
  })

  /** A chat model's context here, for the local CLI's connect. */
  readonly modelContext: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    never,
    HttpServerRequest.HttpServerRequest | ChildProcessSpawner.ChildProcessSpawner
  > = Effect.gen({ self: this }, function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    if (!instanceTokenMatches(this.cfg.root?.instance, headersOf(req))) return bare(404)
    const id = new URL(req.url, "http://localhost").searchParams.get("model") ?? ""
    // Only a model /v1/models lists: a catalog LLM or an import. A plan is made for any id.
    let known = this.cfg.catalog.byId(id)?.kind === "llm"
    if (!known && this.cfg.library !== undefined) {
      const e = yield* Effect.option(this.cfg.library.importedById(id))
      known = Option.isSome(e) && e.value !== undefined
    }
    if (!known) return bare(404)
    const running = this.cfg.llm.running()
    let plan = running.plan
    if (id !== running.modelId) plan = Option.getOrUndefined(yield* Effect.option(this.cfg.llm.plan(id)))
    if (id === "" || plan === undefined) return bare(404)
    return sortedJSON(200, { contextLength: plan.budget.effective_context })
  })
}
