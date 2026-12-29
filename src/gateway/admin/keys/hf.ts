// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * /_localbase/hf-token: where the Hugging Face token comes from, saving and clearing it, and asking the
 * Hub whose it is.
 */
import { Effect, Result, Schema } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { authenticated, can, type Principal } from "../../../auth/auth.ts"
import { updateConfig } from "../../../conf/active.ts"
import { hfEndpoint, hfToken as hubToken } from "../../../hub/settings.ts"
import { trimWhitespace } from "../../../obs/otlpconfig.ts"
import { usable } from "../../../secrets/envelope.ts"
import { SecretKeyError } from "../../../secrets/keyfile.ts"
import { type Config as StoreConfig, cloneConfig } from "../../../store/config.ts"
import type { Store } from "../../../store/handle.ts"
import * as ApiError from "../../httpx/errors.ts"
import { utf8Text } from "../../httpx/encode.ts"
import { readBounded as readRequest, bodyReader } from "../../httpx/json.ts"
import { validJSON } from "../../httpx/management.ts"
import { error, fail } from "../respond.ts"
import { readBounded } from "../../../shared/body.ts"
import { maybe, jsonReader, text } from "../../../shared/schema.ts"

type Request = HttpServerRequest.HttpServerRequest
type Response = HttpServerResponse.HttpServerResponse

/** What the Hugging Face token route needs. */
export interface HFOptions {
  readonly store: Store
  readonly rootDir: string
  readonly llm?: { config(): StoreConfig; setConfig(cfg: StoreConfig): void } | undefined
  readonly caller: Effect.Effect<Principal, never, Request>
  /** Reaches the Hub (tests answer for it). */
  readonly fetch?: typeof fetch | undefined
}

const HF_TOKEN = /^[\x21-\x7e]{8,256}$/

const CHECK_TIMEOUT_MS = 15_000
const MAX_ANSWER = 1 << 20

const Holder = Schema.Struct({
  name: maybe(Schema.String),
  auth: maybe(Schema.Struct({ accessToken: maybe(Schema.Struct({ role: maybe(Schema.String) })) }))
})
const readHolder = jsonReader(Holder)

const unreachable = (message: string) => ({ message, state: "unreachable" })

/** What the Hub's whoami answer says of the token it was asked about. */
const verdict = (r: globalThis.Response) =>
  Effect.gen(function* () {
    if (r.status === 401 || r.status === 403) return { state: "invalid" }
    if (!r.ok) return unreachable(`Hugging Face answered ${r.status} while checking the token.`)
    const body = yield* Effect.option(readBounded(r, MAX_ANSWER))
    const who = body._tag === "Some" ? Result.getOrUndefined(readHolder(body.value)) : undefined
    if (who === undefined) return unreachable("Hugging Face sent an unexpected answer while checking the token.")
    return { name: who.name ?? null, role: who.auth?.accessToken?.role ?? null, state: "valid" }
  }).pipe(Effect.ensuring(Effect.promise(async () => r.body?.cancel().catch(() => {}))))

/** Asks the Hub who a token belongs to. */
const checkHFToken = (token: string, fetcher: typeof fetch = fetch): Effect.Effect<Record<string, unknown>> =>
  Effect.gen(function* () {
    const base = yield* hfEndpoint
    const answered = yield* Effect.option(
      Effect.tryPromise(() =>
        fetcher(base + "/api/whoami-v2", {
          headers: { Accept: "application/json", Authorization: "Bearer " + token },
          signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
        })
      )
    )
    if (answered._tag === "None") return unreachable("Could not reach Hugging Face to check the token.")
    return yield* verdict(answered.value)
  })

/** Where the token comes from: saved, HF_TOKEN, or nowhere. */
const status = (st: Store): Effect.Effect<Record<string, unknown>> =>
  Effect.gen(function* () {
    const cfg = yield* Effect.option(st.loadConfig())
    const saved = cfg._tag === "Some" && usable(cfg.value.hfToken) !== ""
    const fromEnv = (yield* hubToken()) !== ""
    return { configured: saved || fromEnv, envAvailable: fromEnv, source: saved ? "saved" : fromEnv ? "env" : null }
  })

const save = (o: HFOptions, token: string) =>
  updateConfig(
    o.rootDir,
    o.store,
    (saved) => {
      saved.hfToken = token
      return Result.succeed(undefined)
    },
    (saved) =>
      Effect.sync(() => {
        if (o.llm === undefined) return
        // Downloads read it from here. Only this changes: the rest may hold overrides.
        const next = cloneConfig(o.llm.config())
        next.hfToken = saved.hfToken
        o.llm.setConfig(next)
      })
  )

const readRequestBody = bodyReader(
  Schema.Struct({ action: text, token: maybe(Schema.String), validate: Schema.optionalKey(Schema.Boolean) })
)

const NO_STORE = { "cache-control": "no-store" }

export const hfToken = (o: HFOptions): Effect.Effect<Response, never, Request> =>
  Effect.gen(function* () {
    const p = yield* o.caller
    if (!authenticated(p)) return ApiError.toResponse(yield* ApiError.unauthorizedHere)
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.method !== "GET" && request.method !== "POST") {
      // Checked here, not by the route table's gate: this handler authenticates the caller first, and 401 comes before 405.
      return ApiError.toResponse(ApiError.methodNotAllowed("GET, POST"))
    }
    if (!can(p, "models:manage")) return ApiError.toResponse(yield* ApiError.forbiddenHere)
    if (request.method === "GET") return ApiError.json(200, yield* status(o.store), NO_STORE)
    const tooLarge = () =>
      error(413, "validation_failed", "Hugging Face token body exceeds the 1024 byte limit.", undefined, {
        ...NO_STORE,
        connection: "close"
      })
    if (Number(request.headers["content-length"] ?? "NaN") > 1024) return tooLarge()
    const read = yield* Effect.result(readRequest(1024))
    if (read._tag === "Failure" || read.success.length > 1024) return tooLarge()
    const text = utf8Text(read.success)
    const badRequest = (message: string) => fail(ApiError.badRequest(message), NO_STORE)
    if (!validJSON(text)) return badRequest("Invalid Hugging Face token payload.")
    const asked = readRequestBody(text)
    let ok = asked !== undefined
    const action = asked?.action
    const given = asked?.token
    const validate = asked?.validate
    const token = given === undefined ? "" : trimWhitespace(given)
    switch (action) {
      case "save":
        ok = ok && given !== undefined && HF_TOKEN.test(token)
        break
      case "clear":
      case "validate":
        ok = ok && given === undefined && validate === undefined
        break
      default:
        ok = false
    }
    if (!ok) return badRequest("Expected a Hugging Face access token without spaces (8 to 256 characters).")
    const fetcher = o.fetch ?? fetch
    switch (action) {
      case "clear": {
        if ((yield* Effect.result(save(o, "")))._tag === "Failure") {
          return fail(ApiError.serviceUnavailable("Configuration"), NO_STORE)
        }
        return ApiError.json(200, yield* status(o.store), NO_STORE)
      }
      case "validate": {
        const cfg = yield* Effect.option(o.store.loadConfig())
        const t = yield* hubToken(cfg._tag === "Some" ? cfg.value.hfToken : "")
        if (t === "") {
          return error(
            409,
            "hf_token_missing",
            "No Hugging Face token is saved or set in HF_TOKEN.",
            undefined,
            NO_STORE
          )
        }
        const out = yield* status(o.store)
        const check = yield* checkHFToken(t, fetcher)
        return ApiError.json(200, { check, ...out }, NO_STORE)
      }
    }
    let check: Record<string, unknown> | undefined
    if (validate === undefined || validate) {
      check = yield* checkHFToken(token, fetcher)
      if (check["state"] === "invalid") {
        return error(
          400,
          "hf_token_invalid",
          "Hugging Face rejected that token, so it was not saved. Copy a fresh read token from huggingface.co/settings/tokens.",
          undefined,
          NO_STORE
        )
      }
    }
    const saved = yield* Effect.result(save(o, token))
    if (saved._tag === "Failure") {
      if (saved.failure instanceof SecretKeyError)
        return error(409, "secrets_key_unavailable", saved.failure.message, undefined, NO_STORE)
      return fail(ApiError.serviceUnavailable("Configuration"), NO_STORE)
    }
    const out = yield* status(o.store)
    return ApiError.json(200, check === undefined ? out : { check, ...out }, NO_STORE)
  })
