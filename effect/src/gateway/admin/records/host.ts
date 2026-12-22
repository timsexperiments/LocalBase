// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * GET /_localbase/host, PUT /_localbase/computer-name and GET /_localbase/models/{id}/admission
 * (internal/gateway/admin/records/host.go, DESIGN §26): what the machine is doing, truthfully and
 * cheaply. An unknown figure is null, never 0. Reads share one sample a second, so polling never
 * spawns a process per call.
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
import { setSetting, setting } from "../../../store/localSchema.ts"
import { failureError } from "../../../video/failure.ts"
import * as ApiError from "../../httpx/errors.ts"
import { utf8Text } from "../../httpx/encode.ts"
import { readBounded } from "../../httpx/json.ts"
import { trimWhitespace } from "../../../obs/otlpconfig.ts"
import { goMap, jsonMap } from "../respond.ts"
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
    const out: Record<string, unknown> = {
      total: memoryFigure(total),
      available: memoryFigure(available),
      pressure: available >= 0 ? o.memory.pressureState() : null,
      localBase: { bytes: sum, runtimes, source },
      other
    }
    // Absent otherwise.
    if (available >= 0 && o.memory.settling()) out["settling"] = true
    return goMap(out)
  })

const hostActivity = (o: Options): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  let busy = false
  const add = (name: string, configured: boolean, inFlight: number, queued: number) => {
    out[name] = { configured, inFlight, queued }
    busy = busy || inFlight > 0 || queued > 0
  }
  const llm = o.runtimes.llm
  if (llm !== undefined) {
    const a = llm.activity()
    add("llm", true, a.inFlight, a.queued)
  } else add("llm", false, 0, 0)
  for (const name of ["stt", "tts", "image", "video"]) {
    const svc = service(o, name)
    if (svc === undefined) {
      add(name, false, 0, 0)
      continue
    }
    const a = svc.activity()
    let inFlight = a.inFlight
    if (name === "video" && o.videoJobs !== undefined) inFlight = Math.max(inFlight, o.videoJobs.activeJobs)
    add(name, true, inFlight, a.queued)
  }
  const runs = o.activeRuns?.() ?? 0
  out["runs"] = { active: runs }
  out["busy"] = busy || runs > 0
  return goMap(out)
}

/** hostAPI serves GET /_localbase/host (models:read; the route table checks it). */
export const hostAPI = (o: Options): Effect.Effect<Response> =>
  Effect.gen(function* () {
    const { name, source } = yield* computerName(o)
    const host = goMap({
      name: name === "" ? null : name,
      nameSource: source,
      memory: yield* hostMemory(o),
      activity: hostActivity(o)
    })
    return jsonMap(200, { host, capturedAt: Date.now() }, NO_STORE)
  })

/** Go's unicode.IsControl: C0, DEL and C1. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

/** The top-level members of a valid JSON object text, in order, duplicates kept (JSON.parse keeps only the last). */
const members = (text: string): Array<readonly [string, unknown]> => {
  const out: Array<readonly [string, unknown]> = []
  const ws = (i: number) => {
    while (i < text.length && " \t\n\r".includes(text.charAt(i))) i++
    return i
  }
  // The end of the string literal that starts at i (its opening quote).
  const stringEnd = (i: number) => {
    for (i++; text.charAt(i) !== '"'; i++) if (text.charAt(i) === "\\") i++
    return i + 1
  }
  let i = ws(ws(0) + 1) // past the opening brace
  while (text.charAt(i) === '"') {
    const keyEnd = stringEnd(i)
    const key: unknown = JSON.parse(text.slice(i, keyEnd))
    const from = ws(ws(keyEnd) + 1) // past the colon
    let j = from
    let depth = 0
    for (; j < text.length; j++) {
      const c = text.charAt(j)
      if (c === '"') j = stringEnd(j) - 1
      else if (c === "{" || c === "[") depth++
      else if (c === "}" || c === "]") {
        if (depth === 0) break
        depth--
      } else if (c === "," && depth === 0) break
    }
    out.push([String(key), JSON.parse(text.slice(from, j))])
    i = text.charAt(j) === "," ? ws(j + 1) : j
  }
  return out
}

/**
 * json.Unmarshal into struct{ Name *string }: the name, or undefined when that fails or leaves it nil.
 * Members are taken in order: a later null sets the name back to nil, and a member of the wrong type
 * fails the whole decode even when a later one is a string.
 */
const nameField = (text: string): string | undefined => {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return undefined
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return undefined
  let name: string | undefined
  // Go matches the field name exactly, else case-insensitively; the last member that matches wins.
  for (const [k, value] of members(text)) {
    if (k.toLowerCase() !== "name") continue
    if (value === null) name = undefined
    else if (typeof value !== "string") return undefined
    else name = value
  }
  return name
}

/** computerNameAPI serves PUT /_localbase/computer-name (models:manage). An empty name goes back to the machine's own. */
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
    const given = body._tag === "Failure" || body.success.length > 1024 ? undefined : nameField(utf8Text(body.success))
    if (given === undefined) return ApiError.toResponse(ApiError.badRequest("Provide a name."))
    const name = trimWhitespace(given)
    if ([...name].length > 64 || CONTROL.test(name)) {
      return ApiError.toResponse(
        ApiError.badRequest("A computer name is at most 64 characters, with no control characters.")
      )
    }
    if ((yield* Effect.result(setSetting(o.store.sql, COMPUTER_NAME_KEY, name)))._tag === "Failure") {
      return ApiError.toResponse(ApiError.serviceUnavailable("Settings"))
    }
    const got = yield* computerName(o)
    return jsonMap(200, { name: got.name, nameSource: got.source })
  })

/** What a refusal would answer, so a preview shows the real refusal's status, code and message. */
const refusalFor = (err: unknown, id: string, service: string): Record<string, unknown> => {
  const permanent = err instanceof AdmissionError && err.permanent
  if (service === "video") {
    // A video request is accepted and its job then fails with this code.
    const f = failureError(err)
    return goMap({
      status: null,
      jobFailure: true,
      code: f.code,
      message: f.message ?? null,
      permanent,
      retryAfter: null
    })
  }
  const e = runtimeApiError(err, id, service)
  const retry = Object.entries(e.headers ?? {}).find(([k]) => k.toLowerCase() === "retry-after")?.[1]
  // A bodiless answer (499) has no message to show.
  const bodiless = e.status === 499 && e.code === "client_closed_request"
  return goMap({
    status: e.status,
    jobFailure: false,
    code: bodiless ? null : e.code,
    message: bodiless ? "" : e.message,
    permanent,
    retryAfter: retry === undefined || retry === "" ? null : retry
  })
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
    const body: Record<string, unknown> = {
      modelId: id,
      runtime: name,
      admitted: err === undefined,
      demandSource: outcome.demand?.confidence ?? "",
      refusal: null,
      requestedBytes: null,
      reserveBytes: null,
      availableBytes: null,
      pool: null
    }
    if (preview.requestedBytes > 0 || preview.reserveBytes > 0) {
      body["requestedBytes"] = preview.requestedBytes
      body["reserveBytes"] = preview.reserveBytes
      body["availableBytes"] = known(preview.availableBytes)
      body["pool"] = preview.poolId
    } else if (err instanceof AdmissionError) {
      body["requestedBytes"] = err.requestedBytes
      body["reserveBytes"] = err.reserveBytes
    }
    if (err !== undefined) body["refusal"] = refusalFor(err, id, serviceName)
    return jsonMap(200, body, NO_STORE)
  })
