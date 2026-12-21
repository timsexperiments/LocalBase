// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Custom voice profiles (internal/gateway/admin/records/voices.go, the TS voice-http contract):
 *
 *     GET    /_localbase/voices             models:read    list, limits, consent statement
 *     POST   /_localbase/voices             models:manage  multipart name, consent=true, audio (WAV)
 *     GET    /_localbase/voices/{id}        models:read
 *     PATCH  /_localbase/voices/{id}        models:manage  {"name": ...}
 *     DELETE /_localbase/voices/{id}        models:manage
 *     GET    /_localbase/voices/{id}/audio  models:manage  the normalized reference WAV
 *
 * Voices are model inputs stored under the root, so they follow the model permissions. Ids are never
 * decoded; anything else is an unmatched route.
 */
import { Effect, Result } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import * as fs from "node:fs"
import { authenticated, can, ownerId } from "../../../auth/auth.ts"
import { pathOf } from "../../browser/paths.ts"
import { goQuote } from "../../../termsafe/termsafe.ts"
import {
  CONSENT_STATEMENT,
  ID_PATTERN,
  LIMIT,
  MAX_SECONDS,
  MAX_UPLOAD_BYTES,
  MIN_SECONDS,
  parseName,
  publicVoice,
  type Voice,
  VoiceError
} from "../../../voices/voices.ts"
import * as ApiError from "../../httpx/errors.ts"
import { utf8Text } from "../../httpx/gojson.ts"
import { readBounded } from "../../httpx/json.ts"
import { validJSON } from "../../httpx/management.ts"
import { readMultipart } from "../../httpx/multipart.ts"
import { error, fail, jsonMap } from "../respond.ts"
import type { Options, Request, Response } from "./options.ts"

/**
 * What a voice upload's form may add to the audio's own limit (MAX_UPLOAD_BYTES): the body is refused
 * past the two together.
 */
export const VOICE_MULTIPART_OVERHEAD = 16 * 1024

const NO_STORE = { "cache-control": "no-store" }

/** The answer for a voices.Error, with its status and param; undefined for any other failure. */
export const voiceErrorResponse = (err: unknown): Response | undefined => {
  if (!(err instanceof VoiceError)) return undefined
  let status = 400
  let param: string | undefined = "audio"
  switch (err.code) {
    case "voice_not_found":
      status = 404
      param = undefined
      break
    case "voice_name_taken":
    case "voice_limit_reached":
      status = 409
      param = "name"
      break
    case "audio_too_large":
      status = 413
      break
    case "consent_required":
      param = "consent"
      break
    case "invalid_voice_name":
      param = "name"
      break
  }
  return error(status, err.code, err.message, param, NO_STORE)
}

const notFound = () => error(404, "voice_not_found", "Voice not found.", undefined, NO_STORE)

const errorText = (e: unknown): string =>
  typeof e === "object" && e !== null && "message" in e && typeof e.message === "string" ? e.message : String(e)

/** A change, by id only: display names can be personal names, and audio never leaves the store. */
const logVoice = (action: string, v: Voice) =>
  Effect.logInfo("Custom voice " + action + ".").pipe(
    Effect.annotateLogs({
      event: "voices." + action,
      category: "gateway",
      component: "voices",
      runtime: "tts",
      voice_id: v.id,
      ...(action === "created" ? { duration_ms: v.durationMs } : {})
    })
  )

/** A decoded JSON value's type, as zod names it. */
const jsonKindOf = (v: unknown): string => {
  if (v === null) return "null"
  if (Array.isArray(v)) return "array"
  switch (typeof v) {
    case "string":
      return "string"
    case "boolean":
      return "boolean"
    case "number":
      return "number"
  }
  return "object"
}

/** A JSON object's top-level keys in input order, once each. */
export const objectKeys = (text: string): Array<string> => {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return []
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return []
  // JSON.parse keeps keys in insertion order, except that integer-like keys come first; read them
  // from the text instead, as Go's token stream does.
  const keys: Array<string> = []
  const seen = new Set<string>()
  let depth = 0
  let expectKey = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1
      if (depth === 1 && expectKey) {
        const k = JSON.parse(text.slice(i, j + 1)) as string
        if (!seen.has(k)) {
          seen.add(k)
          keys.push(k)
        }
        expectKey = false
      }
      i = j
    } else if (c === "{" || c === "[") {
      depth++
      if (depth === 1 && c === "{") expectKey = true
    } else if (c === "}" || c === "]") depth--
    else if (c === "," && depth === 1) expectKey = true
  }
  return keys
}

/** The name of a rename, or its refusal. */
const parseRename = (): Effect.Effect<Result.Result<string, Response>, never, Request> =>
  Effect.gen(function* () {
    const limit = 1024
    const request = yield* HttpServerRequest.HttpServerRequest
    const body = yield* Effect.result(readBounded(limit))
    const tooLarge = Number(request.headers["content-length"] ?? "NaN") > limit
    if (tooLarge || (body._tag === "Success" && body.success.length > limit)) {
      return Result.fail(
        error(413, "validation_failed", "Voice update body exceeds the 1024 byte limit.", undefined, {
          ...NO_STORE,
          connection: "close"
        })
      )
    }
    const text = body._tag === "Success" ? utf8Text(body.success) : ""
    if (body._tag === "Failure" || !validJSON(text)) {
      return Result.fail(fail(ApiError.badRequest("Send a JSON body with a name."), NO_STORE))
    }
    const invalid = (message: string) => Result.fail(error(400, "invalid_voice_name", message, "name", NO_STORE))
    const input: unknown = JSON.parse(text)
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      return invalid("Invalid input: expected object, received " + jsonKindOf(input))
    }
    if (!Object.hasOwn(input, "name")) return invalid("Invalid input: expected string, received undefined")
    const raw: unknown = (input as Record<string, unknown>)["name"] // an object: checked above
    if (typeof raw !== "string") return invalid("Invalid input: expected string, received " + jsonKindOf(raw))
    const parsed = parseName(raw)
    if (Result.isFailure(parsed)) return invalid(parsed.failure.message)
    const extra = objectKeys(text)
      .filter((k) => k !== "name")
      .map(goQuote)
    if (extra.length === 0) return Result.succeed(raw)
    if (extra.length === 1) return invalid("Unrecognized key: " + (extra[0] ?? ""))
    return invalid("Unrecognized keys: " + extra.join(", "))
  })

/** The fields of a voice upload, or its refusal. */
const parseCreate = (): Effect.Effect<
  Result.Result<{ readonly name: string; readonly consent: boolean; readonly audio: Uint8Array }, Response>,
  never,
  Request
> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const contentType = request.headers["content-type"] ?? ""
    if (!contentType.toLowerCase().startsWith("multipart/form-data;")) {
      return Result.fail(
        error(
          415,
          "unsupported_media_type",
          "Send multipart/form-data with name, consent and audio fields.",
          undefined,
          NO_STORE
        )
      )
    }
    const limit = MAX_UPLOAD_BYTES + VOICE_MULTIPART_OVERHEAD
    const tooLarge = () =>
      Result.fail(
        error(413, "audio_too_large", `Audio exceeds the ${MAX_UPLOAD_BYTES / (1024 * 1024)} MiB limit.`, "audio", {
          ...NO_STORE,
          connection: "close"
        })
      )
    if (Number(request.headers["content-length"] ?? "NaN") > limit) return tooLarge()
    const invalidForm = () => Result.fail(fail(ApiError.badRequest("Invalid form data payload."), NO_STORE))
    const body = yield* Effect.result(readBounded(limit))
    if (body._tag === "Failure") return invalidForm()
    if (body.success.length > limit) return tooLarge()
    const read = readMultipart(contentType, body.success)
    if ("error" in read) return invalidForm()
    const first = (field: string) => read.form.get(field)?.[0]
    const n = first("name")
    const c = first("consent")
    const a = first("audio")
    if (n === undefined || n.isFile) {
      return Result.fail(error(400, "invalid_voice_name", "Voice name is required.", "name", NO_STORE))
    }
    if (a === undefined || !a.isFile) {
      return Result.fail(
        error(400, "unsupported_audio_format", "Attach the reference recording as the audio field.", "audio", NO_STORE)
      )
    }
    // The upload's filename and declared type are ignored; only its bytes count.
    return Result.succeed({ name: n.value, consent: c !== undefined && !c.isFile && c.value === "true", audio: a.file })
  })

/** voicesAPI serves /_localbase/voices and the paths below it. */
export const voicesAPI = (o: Options): Effect.Effect<Response, never, Request> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const path = pathOf(request.url)
    let kind = "collection"
    let id = ""
    if (path.startsWith("/_localbase/voices/")) {
      const parts = path.slice("/_localbase/voices/".length).split("/")
      const [first = "", second] = parts
      if (parts.length === 1 && ID_PATTERN.test(first)) {
        kind = "voice"
        id = first
      } else if (parts.length === 2 && second === "audio" && ID_PATTERN.test(first)) {
        kind = "audio"
        id = first
      } else return yield* o.unmatched
    } else if (path !== "/_localbase/voices") return yield* o.unmatched
    const p = yield* o.caller
    if (!authenticated(p)) return fail(yield* ApiError.unauthorizedHere, NO_STORE)
    const store = o.voices
    if (store === undefined) return fail(ApiError.notConfigured("Voices"), NO_STORE)
    const canManage = can(p, "models:manage")
    const canRead = can(p, "models:read")
    const failed = (err: unknown) =>
      Effect.gen(function* () {
        const known = voiceErrorResponse(err)
        if (known !== undefined) return known
        yield* Effect.logError("Voice operation failed.").pipe(
          Effect.annotateLogs({ event: "voices.failed", error: errorText(err) })
        )
        return fail(ApiError.serviceUnavailable("Voices"), NO_STORE)
      })
    const shown = (v: Voice): Voice => (canManage ? v : publicVoice(v))
    const forbidden = Effect.map(ApiError.forbiddenHere, (e) => fail(e, NO_STORE))

    if (kind === "collection") {
      if (request.method === "GET") {
        if (!canRead) return yield* forbidden
        const list = yield* Effect.result(store.list())
        if (list._tag === "Failure") return yield* failed(list.failure)
        return jsonMap(
          200,
          {
            object: "list",
            data: list.success.map(shown),
            canManage,
            limits: {
              maxSeconds: MAX_SECONDS,
              maxUploadBytes: MAX_UPLOAD_BYTES,
              maxVoices: LIMIT,
              minSeconds: MIN_SECONDS
            },
            consentStatement: CONSENT_STATEMENT
          },
          NO_STORE
        )
      }
      if (request.method !== "POST") {
        // Checked here, not by the route table's gate: the method allowed depends on the path below the route.
        return fail(ApiError.methodNotAllowed("GET, POST"), NO_STORE)
      }
      if (!canManage) return yield* forbidden
      const form = yield* parseCreate()
      if (Result.isFailure(form)) return form.failure
      const { name, consent, audio } = form.success
      const made = yield* Effect.result(store.create(name, consent, audio, ownerId(p)))
      if (made._tag === "Failure") return yield* failed(made.failure)
      yield* logVoice("created", made.success)
      return ApiError.json(201, made.success, NO_STORE)
    }

    if (kind === "audio") {
      if (request.method !== "GET") return fail(ApiError.methodNotAllowed("GET"), NO_STORE)
      // The reference is a recording of a person; only managers replay it.
      if (!canManage) return yield* forbidden
      const resolved = yield* Effect.result(store.resolve(id))
      if (resolved._tag === "Failure") return yield* failed(resolved.failure)
      let bytes: Uint8Array
      try {
        if (resolved.success === "") return notFound()
        bytes = fs.readFileSync(resolved.success)
      } catch {
        return notFound()
      }
      return HttpServerResponse.uint8Array(bytes, {
        status: 200,
        contentType: "audio/wav",
        headers: { ...NO_STORE, "content-length": String(bytes.length), "x-content-type-options": "nosniff" }
      })
    }

    switch (request.method) {
      case "GET": {
        if (!canRead) return yield* forbidden
        const v = yield* Effect.result(store.get(id))
        if (v._tag === "Failure") return yield* failed(v.failure)
        if (v.success === undefined) return notFound()
        return ApiError.json(200, shown(v.success), NO_STORE)
      }
      case "PATCH": {
        if (!canManage) return yield* forbidden
        const name = yield* parseRename()
        if (Result.isFailure(name)) return name.failure
        const v = yield* Effect.result(store.rename(id, name.success))
        if (v._tag === "Failure") return yield* failed(v.failure)
        yield* logVoice("renamed", v.success)
        return ApiError.json(200, v.success, NO_STORE)
      }
      case "DELETE": {
        if (!canManage) return yield* forbidden
        const v = yield* Effect.result(store.remove(id))
        if (v._tag === "Failure") return yield* failed(v.failure)
        yield* logVoice("deleted", v.success)
        return jsonMap(200, { id: v.success.id, object: "localbase.voice", deleted: true }, NO_STORE)
      }
    }
    // Checked here, not by the route table's gate: the method allowed depends on the path below the route.
    return fail(ApiError.methodNotAllowed("GET, PATCH, DELETE"), NO_STORE)
  })
