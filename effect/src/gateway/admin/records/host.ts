// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * GET /_localbase/host, PUT /_localbase/computer-name and GET /_localbase/models/{id}/admission: what
 * the machine is doing. An unknown figure is null, never 0. Reads share one sample a second, so polling
 * never spawns a process per call.
 */
import { Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import { hostname } from "node:os"
import { authenticated, can } from "../../../auth/auth.ts"
import { queryGet, queryOf } from "../../../auth/web.ts"
import { AdmissionError } from "../../../memory/admission.ts"
import type { AdmissionPreview } from "../../../memory/controller.ts"
import type { Demand } from "../../../memory/estimate.ts"
import { ModelNotFoundError } from "../../../runtime/errors.ts"
import { runtimeApiError } from "../../../runtime/events.ts"
import { setSetting, setting } from "../../../store/settings.ts"
import { failureError } from "../../../video/failure.ts"
import * as ApiError from "../../httpx/errors.ts"
import { utf8Text } from "../../httpx/encode.ts"
import { readBounded } from "../../httpx/json.ts"
import { trimWhitespace } from "../../../obs/otlpconfig.ts"
import { isObject } from "../../../shared/guards.ts"
import type { Options, Request, Response, ServiceRuntime, Spawner } from "./options.ts"

/** Holds the owner's name for this computer. It stays out of logs and diagnostics. */
export const COMPUTER_NAME_KEY = "host.name"

const NO_STORE = { "cache-control": "no-store" }

const known = (v: number): number | null => (v < 0 ? null : v)

/** The owner's name, else this machine's, without .local; and where it came from. */
export const computerName = (o: Options): Effect.Effect<{ readonly name: string; readonly source: string }> =>
  Effect.gen(function* () {
    const v = yield* Effect.result(setting(o.store.sql, COMPUTER_NAME_KEY))
    if (v._tag === "Success" && v.success !== undefined && v.success !== "")
      return { name: v.success, source: "setting" }
    try {
      const name = (o.hostname ?? hostname)()
      return { name: name.endsWith(".local") ? name.slice(0, -".local".length) : name, source: "system" }
    } catch {
      return { name: "", source: "unavailable" }
    }
  })

const service = (o: Options, name: string): ServiceRuntime | undefined => {
  switch (name) {
    case "stt":
      return o.runtimes.stt
    case "tts":
      return o.runtimes.tts
    case "image":
      return o.runtimes.image
    case "video":
      return o.runtimes.video
  }
  return undefined
}

const runtimeModel = (o: Options, name: string): string | null => {
  let id = ""
  if (name === "llm") id = o.runtimes.llm?.running().modelId ?? ""
  else id = service(o, name)?.running() ?? ""
  return id === "" ? null : id
}

const memoryFigure = (v: number) => (v < 0 ? { bytes: null, source: "unavailable" } : { bytes: v, source: "system" })

const hostMemory = (o: Options): Effect.Effect<Record<string, unknown>> =>
  Effect.gen(function* () {
    const topo = o.memory.topology()
    const snap = yield* o.memory.snapshot()
    const total = topo.systemCapacity > 0 ? topo.systemCapacity : -1
    const available = snap.available
    const runtimes: Array<Record<string, unknown>> = []
    let sum = 0
    let measured = 0
    let planned = 0
    for (const m of yield* o.memory.runtimes()) {
      const isMeasured = m.measuredBytes >= 0
      const bytes = isMeasured ? m.measuredBytes : m.plannedBytes
      if (isMeasured) measured++
      else planned++
      sum += bytes
      runtimes.push({
        runtime: m.runtime,
        modelId: runtimeModel(o, m.runtime),
        bytes,
        // measured, or planned when there is no reading.
        source: isMeasured ? "measured" : "planned",
        plannedBytes: m.plannedBytes,
        measuredBytes: known(m.measuredBytes)
      })
    }
    let source = "none"
    if (measured > 0 && planned > 0) source = "mixed"
    else if (measured > 0) source = "measured"
    else if (planned > 0) source = "planned"
    const other =
      total >= 0 && available >= 0
        ? { bytes: Math.max(0, total - available - sum), source: "derived" }
        : { bytes: null, source: "unavailable" }
    return {
      available: memoryFigure(available),
      localBase: { bytes: sum, runtimes, source },
      other,
      pressure: available >= 0 ? o.memory.pressureState() : null,
      // Absent unless it is.
      ...(available >= 0 && o.memory.settling() ? { settling: true } : {}),
      total: memoryFigure(total)
    }
  })

const hostActivity = (o: Options): Record<string, unknown> => {
  let busy = false
  const activity = (configured: boolean, inFlight: number, queued: number) => {
    busy = busy || inFlight > 0 || queued > 0
    return { configured, inFlight, queued }
  }
  const media = (name: "stt" | "tts" | "image" | "video") => {
    const svc = service(o, name)
    if (svc === undefined) return activity(false, 0, 0)
    const { inFlight, queued } = svc.activity()
    const jobs = name === "video" ? (o.videoJobs?.activeJobs ?? 0) : 0
    return activity(true, Math.max(inFlight, jobs), queued)
  }
  const image = media("image")
  const a = o.runtimes.llm?.activity()
  const llm = a === undefined ? activity(false, 0, 0) : activity(true, a.inFlight, a.queued)
  const stt = media("stt")
  const tts = media("tts")
  const video = media("video")
  const runs = o.activeRuns?.() ?? 0
  return { busy: busy || runs > 0, image, llm, runs: { active: runs }, stt, tts, video }
}

/** hostAPI serves GET /_localbase/host (models:read; the route table checks it). */
export const hostAPI = (o: Options): Effect.Effect<Response> =>
  Effect.gen(function* () {
    const { name, source } = yield* computerName(o)
    const memory = yield* hostMemory(o)
    const host = {
      activity: hostActivity(o),
      memory,
      name: name === "" ? null : name,
      nameSource: source
    }
    return ApiError.json(200, { capturedAt: Date.now(), host }, NO_STORE)
  })

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

/** Sets the owner's name for this computer; an empty one goes back to the machine's own. */
export const setComputerName = Effect.fn("admin.setComputerName")(function* (o: Options, given: string) {
  const name = trimWhitespace(given)
  if ([...name].length > 64 || CONTROL.test(name)) {
    return yield* ApiError.badRequest("A computer name is at most 64 characters, with no control characters.")
  }
  yield* setSetting(o.store.sql, COMPUTER_NAME_KEY, name).pipe(
    Effect.mapError(() => ApiError.serviceUnavailable("Settings"))
  )
  return yield* computerName(o)
})

const nameOf = (text: string): string | undefined => {
  try {
    const v: unknown = JSON.parse(text)
    return isObject(v) && typeof v["name"] === "string" ? v["name"] : undefined
  } catch {
    return undefined
  }
}

/** computerNameAPI serves PUT /_localbase/computer-name (models:manage). */
export const computerNameAPI = (o: Options): Effect.Effect<Response, never, Request> =>
  Effect.gen(function* () {
    const p = yield* o.caller
    if (!authenticated(p)) return ApiError.toResponse(yield* ApiError.unauthorizedHere)
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.method !== "PUT") {
      // Checked here, not by the route table's gate: this handler authenticates the caller first, and 401 comes before 405.
      return ApiError.toResponse(ApiError.methodNotAllowed("PUT"))
    }
    if (!can(p, "models:manage")) return ApiError.toResponse(yield* ApiError.forbiddenHere)
    const body = yield* Effect.result(readBounded(1024))
    const given = body._tag === "Failure" || body.success.length > 1024 ? undefined : nameOf(utf8Text(body.success))
    if (given === undefined) return ApiError.toResponse(ApiError.badRequest("Provide a name."))
    return yield* setComputerName(o, given).pipe(
      Effect.map((got) => ApiError.json(200, { name: got.name, nameSource: got.source })),
      Effect.catchTag("ApiError", (e) => Effect.succeed(ApiError.toResponse(e)))
    )
  })

/** What a refusal would answer, so a preview shows the real refusal's status, code and message. */
const refusalFor = (err: unknown, id: string, service: string): Record<string, unknown> => {
  const permanent = err instanceof AdmissionError && err.permanent
  if (service === "video") {
    // A video request is accepted and its job then fails with this code.
    const f = failureError(err)
    return { code: f.code, jobFailure: true, message: f.message ?? null, permanent, retryAfter: null, status: null }
  }
  const e = runtimeApiError(err, id, service)
  const retry = Object.entries(e.headers ?? {}).find(([k]) => k.toLowerCase() === "retry-after")?.[1]
  // A bodiless answer (499) has no message to show.
  const bodiless = e.status === 499 && e.code === "client_closed_request"
  return {
    code: bodiless ? null : e.code,
    jobFailure: false,
    message: bodiless ? "" : e.message,
    permanent,
    retryAfter: retry === undefined || retry === "" ? null : retry,
    status: e.status
  }
}

const SERVICE_NAMES: Readonly<Record<string, string>> = { stt: "STT", tts: "TTS", image: "Image", video: "video" }

const EMPTY_PREVIEW: AdmissionPreview = {
  requestedBytes: 0,
  reserveBytes: 0,
  availableBytes: 0,
  poolId: "",
  err: undefined
}

/**
 * admissionAPI serves GET /_localbase/models/{id}/admission: what a request for this model would meet
 * now. It runs the real admission's evaluate and maps the outcome through the real refusal, and
 * starts, stops and installs nothing.
 */
export const admissionAPI = (o: Options, id: string): Effect.Effect<Response, never, Request | Spawner> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.method !== "GET") {
      // Checked here, not by the route table's gate: the method allowed depends on the path below the route.
      return ApiError.toResponse(ApiError.methodNotAllowed("GET"))
    }
    // ?assumeInstalled=1 answers the memory question alone, for a model not yet on disk. The real
    // request would first need the install.
    const assume = queryGet(queryOf(request.url), "assumeInstalled") === "1"
    const spec = o.catalog.byId(id)
    let name = "llm"
    let serviceName = "LLM"
    const llm = o.runtimes.llm
    if (spec !== undefined) name = spec.kind
    else if (llm === undefined || (yield* Effect.result(llm.resolve(id)))._tag === "Failure") {
      return ApiError.toResponse(ApiError.modelNotFound(id)) // neither in the catalog nor imported
    }
    let outcome: { preview: AdmissionPreview; demand: Demand | undefined; err: unknown }
    if (name === "llm") {
      if (llm === undefined) return ApiError.toResponse(ApiError.notConfigured("LLM"))
      const r = yield* Effect.result(llm.previewAdmission(id, assume))
      outcome =
        r._tag === "Success"
          ? { preview: r.success.preview, demand: r.success.demand, err: undefined }
          : { preview: EMPTY_PREVIEW, demand: undefined, err: r.failure }
    } else {
      const svc = service(o, name)
      if (svc === undefined) return ApiError.toResponse(ApiError.notConfigured(name.toUpperCase()))
      serviceName = SERVICE_NAMES[name] ?? name
      const r = yield* Effect.result(svc.previewAdmission(id, assume))
      outcome =
        r._tag === "Success"
          ? { preview: r.success.preview, demand: r.success.demand, err: r.success.missing }
          : { preview: EMPTY_PREVIEW, demand: undefined, err: r.failure }
    }
    if (outcome.err instanceof ModelNotFoundError) return ApiError.toResponse(ApiError.modelNotFound(id))
    const { preview } = outcome
    const err = outcome.err ?? preview.err
    // A refusal with no demand still says what was asked for, when the runtime knows.
    const asked = preview.requestedBytes > 0 || preview.reserveBytes > 0
    const figures = asked ? preview : err instanceof AdmissionError ? err : undefined
    const body = {
      admitted: err === undefined,
      availableBytes: asked ? known(preview.availableBytes) : null,
      demandSource: outcome.demand?.confidence ?? "",
      modelId: id,
      pool: asked ? preview.poolId : null,
      refusal: err === undefined ? null : refusalFor(err, id, serviceName),
      requestedBytes: figures?.requestedBytes ?? null,
      reserveBytes: figures?.reserveBytes ?? null,
      runtime: name
    }
    return ApiError.json(200, body, NO_STORE)
  })
