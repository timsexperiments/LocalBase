// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * /v1/videos (internal/gateway/infer/videos.go, TS video/gateway-handler.ts and the serve wiring):
 * create a job, read its status, fetch its artifact, cancel or delete it. Jobs belong to the
 * principal that created them; without auth they belong to the local owner.
 */
import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import * as fs from "node:fs"
import { ownerId } from "../../auth/auth.ts"
import { imageMimeFromMagic } from "../../mediacheck/imagecheck.ts"
import { Group } from "../../obs/handler.ts"
import { VideoBusyError } from "../../video/errors.ts"
import type { Admission } from "../../video/jobs.ts"
import * as ApiError from "../httpx/errors.ts"
import { decodeBody, readBounded, readJSON } from "../httpx/json.ts"
import { readMultipart } from "../httpx/multipart.ts"
import { CurrentPrincipal } from "../httpx/principal.ts"
import { clientGone, CurrentRequestId, type Handled, type Handler, type ServiceLease } from "./handler.ts"
import { jsNumber } from "./form.ts"
import { payloadTooLargeLimit } from "./images.ts"
import type { Obj } from "./validate.ts"
import {
  projectVideoJob,
  qualifiedVideoInput,
  validateVideoCreate,
  videoJobStatus,
  videoProfileMismatchMessage
} from "./videoContract.ts"

export const LOCAL_VIDEO_OWNER = "anonymous:local"
export const VIDEO_MULTIPART_LIMIT = 9 << 20
export const VIDEO_REFERENCE_LIMIT = 4 << 20
/** A job id as the route accepts it; any other path under /v1/videos/ is an unmatched route, as in TS. */
export const VIDEO_JOB_ID = /^[0-9a-fA-F-]{36}$/

/** Who owns the request's jobs (TS principalOwnerId). */
export const videoOwner = (h: Handler): Effect.Effect<string> =>
  Effect.map(CurrentPrincipal, (p) =>
    h.opts.noAuth || p === undefined || p.kind === "anonymous" ? LOCAL_VIDEO_OWNER : ownerId(p)
  )

const videoJobNotFound = () =>
  new ApiError.ApiError({
    status: 404,
    type: "invalid_request_error",
    code: "video_job_not_found",
    message: "Video job not found."
  })

export type VideoAction = "status" | "content" | "cancel"

/** /v1/videos/{job_id}[/content|/cancel], after the job id matched and the guard passed. */
export const videoJob = (h: Handler, action: VideoAction, id: string): Handled<HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const owner = yield* videoOwner(h)
    const jobs = h.opts.videoJobs
    switch (action) {
      case "status": {
        if (request.method === "DELETE") {
          if (jobs === undefined || !(yield* jobs.delete(owner, id))) return yield* videoJobNotFound()
          return HttpServerResponse.empty({ status: 204 })
        }
        // Checked here, not by the route table's gate: the method allowed depends on the path below the route.
        if (request.method !== "GET") return yield* ApiError.methodNotAllowed("GET, DELETE")
        const j = jobs === undefined ? undefined : yield* jobs.get(owner, id)
        if (j === undefined) return yield* videoJobNotFound()
        return ApiError.json(200, projectVideoJob(j))
      }
      case "content": {
        if (request.method !== "GET") return yield* ApiError.methodNotAllowed("GET")
        const found = jobs === undefined ? undefined : yield* jobs.artifact(owner, id)
        if (found === undefined) return yield* videoJobNotFound()
        let data: Uint8Array
        try {
          data = fs.readFileSync(found.path)
        } catch {
          return yield* videoJobNotFound()
        }
        // Go streams the open file with the artifact's recorded length; an artifact is at most 64 MiB.
        return HttpServerResponse.uint8Array(data, {
          status: 200,
          contentType: found.artifact.mimeType,
          headers: {
            "content-length": String(found.artifact.bytes),
            "x-content-type-options": "nosniff",
            "cache-control": "private, no-store"
          }
        })
      }
      case "cancel": {
        if (request.method !== "POST") return yield* ApiError.methodNotAllowed("POST")
        const c = jobs === undefined ? undefined : yield* jobs.cancel(owner, id)
        if (c === undefined) return yield* videoJobNotFound()
        return ApiError.json(200, projectVideoJob(c.job))
      }
    }
  })

/** Holds the video runtime for a job: acquire already waited for it to start. */
const leaseAdmission = (l: ServiceLease): Admission => ({ ready: Effect.void, release: () => l.release() })

/** POST /v1/videos: starts a job (TS handleVideoGatewayRequest, videoCreate). */
export const videoCreate = (h: Handler): Handled<HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    if (yield* clientGone) return yield* ApiError.clientClosed()
    const rt = h.opts.runtimes.video
    const jobs = h.opts.videoJobs
    if (rt === undefined || jobs === undefined || (rt.config().selected["video"] ?? []).length === 0) {
      return yield* ApiError.notConfigured("Video")
    }
    const req = yield* readVideoCreate
    const c = validateVideoCreate(req)
    if (!c.ok()) return yield* c.error()
    const model = typeof req["model"] === "string" ? req["model"] : ""
    const spec = h.opts.catalog.byId(model)
    if (spec === undefined || spec.kind !== "video" || spec.videoRuntime === undefined) {
      return yield* ApiError.modelNotFound(model)
    }
    const input = qualifiedVideoInput(req, spec)
    if (input === undefined) return yield* ApiError.badRequest(videoProfileMismatchMessage(req, spec))
    const consent = yield* Effect.result(rt.installConsent(model))
    if (consent._tag === "Failure") {
      return yield* new ApiError.ApiError({
        status: 409,
        type: "invalid_request_error",
        code: "model_install_consent_required",
        message: consent.failure.message,
        param: "model"
      })
    }
    const requestId = yield* CurrentRequestId
    let lease: ServiceLease | undefined
    const acquire = rt.acquire(model).pipe(
      Effect.map((l) => {
        lease = l
        return leaseAdmission(l)
      }),
      Effect.mapError((e): Error => (e instanceof Error ? e : new Error(String(e))))
    )
    const stop = Effect.suspend(() => (lease !== undefined ? lease.kill() : Effect.void))
    const owner = yield* videoOwner(h)
    const started = yield* Effect.result(
      jobs.start(owner, input, spec.videoRuntime.qualification.jobDeadlineMs, acquire, stop)
    )
    if (started._tag === "Failure") {
      if (started.failure instanceof VideoBusyError) {
        return yield* new ApiError.ApiError({
          status: 429,
          type: "rate_limit_error",
          code: "video_job_busy",
          message: "A local video job is already in progress.",
          headers: { "retry-after": "1" }
        })
      }
      return yield* ApiError.serviceUnavailable("Video")
    }
    const principal = yield* CurrentPrincipal
    const { job, terminal } = started.success
    yield* Effect.forkDetach(
      Effect.gen(function* () {
        const j = yield* terminal
        const duration = j.terminalAt !== undefined ? j.terminalAt - j.createdAt : 0
        if (h.opts.recordVideoJob !== undefined) {
          yield* h.opts.recordVideoJob(principal, model, videoJobStatus(j.state), duration)
        }
        const failed = j.state === "failed"
        const log = failed ? Effect.logError : Effect.logInfo
        yield* log("A local video job reached a terminal state.").pipe(
          Effect.annotateLogs({
            event: "video.job-terminal",
            category: "runtime",
            component: "video-job-manager",
            runtime: "video",
            request_id: requestId,
            ...(failed ? { error_type: "VideoJobFailure", error: "A local video job failed." } : {}),
            attributes: new Group([
              ["job_id", j.id],
              ["model_id", model],
              ["state", j.state],
              ["duration_ms", duration]
            ])
          })
        )
      })
    )
    return ApiError.json(202, projectVideoJob(job))
  })

/** readVideoCreate: a JSON body, or a multipart form with an optional PNG input_reference file (TS parseCreateRequest). */
const readVideoCreate: Effect.Effect<Obj, ApiError.ApiError, HttpServerRequest.HttpServerRequest> = Effect.gen(
  function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const contentType = request.headers["content-type"] ?? ""
    if (!contentType.toLowerCase().startsWith("multipart/form-data;")) return yield* readJSON
    if (Number(request.headers["content-length"] ?? "NaN") > VIDEO_MULTIPART_LIMIT) {
      return yield* payloadTooLargeLimit(VIDEO_MULTIPART_LIMIT)
    }
    const read = yield* Effect.result(readBounded(VIDEO_MULTIPART_LIMIT))
    if (read._tag === "Success" && read.success.length > VIDEO_MULTIPART_LIMIT) {
      return yield* payloadTooLargeLimit(VIDEO_MULTIPART_LIMIT)
    }
    const parsed = read._tag === "Success" ? readMultipart(contentType, read.success) : undefined
    if (parsed === undefined || "error" in parsed) {
      return yield* ApiError.badRequest("Invalid multipart video request.")
    }
    const form = parsed.form
    const get = (name: string) => form.get(name)?.[0]
    const text = (name: string): unknown => {
      const p = get(name)
      if (p === undefined) return null
      return p.isFile ? {} : p.value
    }
    const numberOf = (name: string): number => {
      const p = get(name)
      if (p === undefined) return 0 // Number(null)
      return p.isFile ? NaN : jsNumber(p.value)
    }
    const payload: Obj = {
      model: text("model"),
      prompt: text("prompt"),
      width: numberOf("width"),
      height: numberOf("height"),
      frames: numberOf("frames"),
      fps: numberOf("fps"),
      input: { kind: "text" }
    }
    if (get("negative_prompt") !== undefined) payload["negative_prompt"] = text("negative_prompt")
    const ref = get("input_reference")
    if (ref !== undefined) {
      if (ref.isFile) {
        if (ref.file.length > VIDEO_REFERENCE_LIMIT || imageMimeFromMagic(ref.file) !== "image/png") {
          return yield* ApiError.badRequest(
            "input_reference must be a PNG file no larger than 4 MiB.",
            "input_reference"
          )
        }
        payload["input_reference"] = "data:image/png;base64," + Buffer.from(ref.file).toString("base64")
      } else payload["input_reference"] = ref.value
    }
    const input = get("input")
    if (input !== undefined && !input.isFile) {
      const decoded = decodeBody(input.value)
      if (decoded === undefined) return yield* ApiError.badRequest("input must be valid JSON.", "input")
      payload["input"] = decoded.value
    }
    if (!validateVideoCreate(payload).ok()) return yield* ApiError.badRequest("Invalid video request.")
    return payload
  }
)
