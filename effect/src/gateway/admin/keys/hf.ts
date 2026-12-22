// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * /_localbase/hf-token (internal/gateway/admin/keys/keys.go, HFToken): where the Hugging Face token
 * comes from, saving and clearing it, and asking the Hub whose it is.
 */
import { Config, Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { authenticated, can, type Principal } from "../../../auth/auth.ts"
import { decodeFields, decodeFirst } from "../../../auth/decode.ts"
import { withOperation } from "../../../lease/lease.ts"
import { trimWhitespace } from "../../../obs/otlpconfig.ts"
import { type Config as StoreConfig, cloneConfig } from "../../../store/config.ts"
import type { Store } from "../../../store/handle.ts"
import * as ApiError from "../../httpx/errors.ts"
import { utf8Text } from "../../httpx/encode.ts"
import { readBounded } from "../../httpx/json.ts"
import { strictDecode, validJSON } from "../../httpx/management.ts"
import { error, fail, goMap, jsonMap } from "../respond.ts"
import { isObject } from "../../../shared/guards.ts"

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

const env = (name: string): Effect.Effect<string> => Config.String(name).pipe(Effect.orElseSucceed(() => ""))

/** The Hugging Face base URL (HF_ENDPOINT overrides it). */
export const hfEndpoint: Effect.Effect<string> = Effect.map(env("HF_ENDPOINT"), (v) => {
  const trimmed = v.replace(/\/+$/, "")
  return trimmed !== "" ? trimmed : "https://huggingface.co"
})

const CHECK_TIMEOUT_MS = 15_000
const MAX_ANSWER = 1 << 20

/** The first MAX_ANSWER bytes of a body (io.LimitReader). */
const limited = async (r: globalThis.Response): Promise<string> => {
  const reader = r.body?.getReader()
  if (reader === undefined) return ""
  const chunks: Array<Uint8Array> = []
  let size = 0
  try {
    while (size < MAX_ANSWER) {
      const { value, done } = await reader.read()
      if (done) break
      chunks.push(value)
      size += value.length
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return utf8Text(Buffer.concat(chunks).subarray(0, MAX_ANSWER))
}

/** json.Decoder.Decode of whoami-v2 into Go's struct: the name and role, or undefined when it can't. */
const readWho = (text: string): { readonly name: unknown; readonly role: unknown } | undefined => {
  try {
    const who = decodeFields(decodeFirst(text), { name: "any", auth: "any" }, true)
    const name = who["name"]
    if (name !== undefined && typeof name !== "string") return undefined
    const auth = who["auth"]
    if (auth !== undefined && !isObject(auth)) return undefined
    const access = auth === undefined ? {} : decodeFields(auth, { accessToken: "any" }, true)
    const token = access["accessToken"]
    if (token !== undefined && !isObject(token)) return undefined
    const role = token === undefined ? undefined : decodeFields(token, { role: "any" }, true)["role"]
    if (role !== undefined && typeof role !== "string") return undefined
    return { name: name ?? null, role: role ?? null }
  } catch {
    return undefined
  }
}

/** CheckHFToken: asks the Hub who a token belongs to. */
export const checkHFToken = (token: string, fetcher: typeof fetch = fetch): Effect.Effect<Record<string, unknown>> =>
  Effect.gen(function* () {
    const base = yield* hfEndpoint
    const unreachable = (message: string) => goMap({ state: "unreachable", message })
    return yield* Effect.promise(async (): Promise<Record<string, unknown>> => {
      let r: globalThis.Response
      try {
        r = await fetcher(base + "/api/whoami-v2", {
          headers: { Accept: "application/json", Authorization: "Bearer " + token },
          signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
        })
      } catch {
        return unreachable("Could not reach Hugging Face to check the token.")
      }
      try {
        if (r.status === 401 || r.status === 403) return { state: "invalid" }
        if (r.status < 200 || r.status > 299) {
          return unreachable(`Hugging Face answered ${r.status} while checking the token.`)
        }
        const who = readWho(await limited(r).catch(() => ""))
        if (who === undefined) return unreachable("Hugging Face sent an unexpected answer while checking the token.")
        return goMap({ state: "valid", name: who.name, role: who.role })
      } finally {
        await r.body?.cancel().catch(() => {})
      }
    })
  })

/** Where the token comes from: saved, HF_TOKEN, or nowhere. */
const status = (st: Store): Effect.Effect<Record<string, unknown>> =>
  Effect.gen(function* () {
    const cfg = yield* Effect.option(st.loadConfig())
    const saved = cfg._tag === "Some" && cfg.value.hfToken !== ""
    const fromEnv = (yield* env("HF_TOKEN")) !== ""
    return { configured: saved || fromEnv, source: saved ? "saved" : fromEnv ? "env" : null, envAvailable: fromEnv }
  })

const saveLocked = (o: HFOptions, token: string) =>
  Effect.gen(function* () {
    const cfg = yield* o.store.loadConfig()
    cfg.hfToken = token
    yield* o.store.saveConfig(cfg)
    if (o.llm !== undefined) {
      // Downloads read it from here. Only this changes: the rest may hold overrides.
      const next = cloneConfig(o.llm.config())
      next.hfToken = token
      o.llm.setConfig(next)
    }
  })

const save = (o: HFOptions, token: string) =>
  withOperation(o.rootDir, "update runtime configuration", saveLocked(o, token))

/** A JSON object member that is present and null (zod's optional() rejects null). */
const nullField = (text: string, name: string): boolean => {
  try {
    const v: unknown = JSON.parse(text)
    return isObject(v) && Object.hasOwn(v, name) && v[name] === null
  } catch {
    return false
  }
}

const NO_STORE = { "cache-control": "no-store" }

/** HFToken: the route. */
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
    if (request.method === "GET") return jsonMap(200, yield* status(o.store), NO_STORE)
    const tooLarge = () =>
      error(413, "validation_failed", "Hugging Face token body exceeds the 1024 byte limit.", undefined, {
        ...NO_STORE,
        connection: "close"
      })
    if (Number(request.headers["content-length"] ?? "NaN") > 1024) return tooLarge()
    const read = yield* Effect.result(readBounded(1024))
    if (read._tag === "Failure" || read.success.length > 1024) return tooLarge()
    const text = utf8Text(read.success)
    const badRequest = (message: string) => fail(ApiError.badRequest(message), NO_STORE)
    if (!validJSON(text)) return badRequest("Invalid Hugging Face token payload.")
    const fields = strictDecode(text, { action: "string", token: "string", validate: "bool" })
    let ok = fields !== undefined
    const action = typeof fields?.["action"] === "string" ? fields["action"] : ""
    const given = typeof fields?.["token"] === "string" ? fields["token"] : undefined
    const validate = typeof fields?.["validate"] === "boolean" ? fields["validate"] : undefined
    const token = given === undefined ? "" : trimWhitespace(given)
    switch (action) {
      case "save":
        ok = ok && given !== undefined && HF_TOKEN.test(token) && !nullField(text, "validate")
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
        return jsonMap(200, yield* status(o.store), NO_STORE)
      }
      case "validate": {
        const cfg = yield* Effect.option(o.store.loadConfig())
        let t = yield* env("HF_TOKEN")
        if (cfg._tag === "Some" && cfg.value.hfToken !== "") t = cfg.value.hfToken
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
        out["check"] = yield* checkHFToken(t, fetcher)
        return jsonMap(200, out, NO_STORE)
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
    if ((yield* Effect.result(save(o, token)))._tag === "Failure") {
      return fail(ApiError.serviceUnavailable("Configuration"), NO_STORE)
    }
    const out = yield* status(o.store)
    if (check !== undefined) out["check"] = check
    return jsonMap(200, out, NO_STORE)
  })
