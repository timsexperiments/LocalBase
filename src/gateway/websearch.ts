// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Web search for Chat: setting the service up, searching, and reading a page of the results or one that
 * such a page links to. What is asked, searched for and found is in the answer to whoever asked and
 * nowhere else: no log, span or error may hold it.
 */
import { Effect, Schema } from "effect"
import { HttpServerRequest, type HttpServerResponse } from "effect/http"
import { loadAccess } from "../auth/access.ts"
import { can, ownerId, type Principal } from "../auth/auth.ts"
import type { Store } from "../store/handle.ts"
import { SecretKeyError } from "../secrets/keyfile.ts"
import type { SecretDatabase } from "../store/secrets.ts"
import { WEB_SEARCH_KEY } from "../store/settings.ts"
import {
  chosenService,
  type Chosen,
  meant,
  publicService,
  searchWith,
  sentToday,
  tryService
} from "../websearch/chosen.ts"
import { type Reason, webError, type WebSearchError } from "../websearch/errors.ts"
import { relatedLinks } from "../websearch/links.ts"
import { readPage } from "../websearch/page.ts"
import { Refs } from "../websearch/refs.ts"
import { MAX_RESULTS, MAX_WORDS } from "../websearch/service.ts"
import { ALLOWED, ChangedMeanwhile, setWebSearch } from "../websearch/setup.ts"
import { plainLine, start } from "../websearch/text.ts"
import { maybe, text } from "../shared/schema.ts"
import type { AuditHost } from "./audit.ts"
import * as ApiError from "./httpx/errors.ts"
import { utf8Text } from "./httpx/encode.ts"
import { bodyReader, readBounded } from "./httpx/json.ts"

type Request = HttpServerRequest.HttpServerRequest
type Response = HttpServerResponse.HttpServerResponse

export interface Options {
  readonly store: Pick<Store, "setting"> & SecretDatabase
  /** Where the sign-in settings are; "" for none. */
  readonly rootDir: string
  readonly caller: Effect.Effect<Principal, never, Request>
  readonly audit: Pick<AuditHost, "auditActor" | "changes">
}

const NO_STORE = { "cache-control": "no-store" }
/** Room for a reference to the longest address. */
const MAX_BODY = 8 << 10
/** How many of the results a test found are shown. */
const SHOWN = 3

const STATUS: Readonly<Record<Reason, number>> = {
  web_search_not_configured: 409,
  web_search_unreachable: 502,
  web_search_no_json: 502,
  web_search_busy: 503,
  web_search_key: 502,
  web_search_limit: 429,
  web_search_failed: 502,
  web_page_not_a_result: 400,
  web_page_blocked: 422,
  web_page_not_text: 422,
  web_page_failed: 422
}

const answered = (e: WebSearchError) =>
  new ApiError.ApiError({
    status: STATUS[e.code],
    type:
      STATUS[e.code] >= 500
        ? "api_error"
        : e.code === "web_search_limit"
          ? "rate_limit_error"
          : "invalid_request_error",
    code: e.code,
    message: e.message,
    headers: NO_STORE
  })

const body = <A, I>(schema: Schema.Codec<A, I>) => {
  const read = bodyReader(schema)
  return Effect.gen(function* () {
    const sent = yield* readBounded(MAX_BODY).pipe(
      Effect.mapError((e) => (e.aborted ? ApiError.clientClosed() : ApiError.invalidJson()))
    )
    const given = sent.length > MAX_BODY ? undefined : read(utf8Text(sent))
    return given ?? (yield* ApiError.invalidJson())
  })
}
const given = maybe(Schema.String)
const readSetup = body(
  Schema.Struct({
    action: text,
    service: given,
    address: given,
    method: given,
    query_field: given,
    key: given,
    key_in: given,
    key_name: given,
    results_at: given,
    url_field: given,
    title_field: given,
    text_field: given,
    per_day: maybe(Schema.Int)
  })
)

const readQuery = body(Schema.Struct({ query: text }))
const readRef = body(Schema.Struct({ ref: text, about: text }))
/** Characters of what a page is read for. */
const MAX_ABOUT = 500
/** Links a page comes with: a few more than a model is told of, as it may have read some. */
const MAX_LINKS = 10
const MAX_LIST = 60

export class WebSearch {
  private readonly refs = new Refs()
  constructor(private readonly o: Options) {}

  private kept<A>(read: Effect.Effect<A, unknown>) {
    return Effect.mapError(read, () => ApiError.serviceUnavailable("Configuration"))
  }

  /** GET and POST /_localbase/web-search. */
  readonly setup: Effect.Effect<Response, never, Request> = Effect.gen({ self: this }, function* () {
    const { method } = yield* HttpServerRequest.HttpServerRequest
    const kept = yield* this.kept(chosenService(this.o.store))
    if (method === "GET") {
      if (kept === undefined) return ApiError.json(200, { address: null }, NO_STORE)
      const counted = typeof kept.shape === "object" && kept.shape.per_day > 0
      const sent = counted ? { sent_today: yield* this.kept(sentToday(this.o.store.sql)) } : {}
      return ApiError.json(200, { ...publicService(kept), ...sent }, NO_STORE)
    }
    const { action, ...given } = yield* readSetup
    const save = Effect.fnUntraced({ self: this }, function* (chosen: Chosen | undefined, tested: object) {
      const managesAccess = can(yield* this.o.caller, "access:manage")
      // Turning it off never waits on the sign-in settings: only who may search from now on does.
      const signIn =
        chosen === undefined || this.o.rootDir === "" ? Effect.succeed(undefined) : loadAccess(this.o.rootDir)
      const { roles, waiting, nobody, command } = yield* Effect.flatMap(signIn, (cfg) =>
        setWebSearch(this.o.store, chosen, managesAccess, cfg, chosen && { kept })
      ).pipe(
        Effect.mapError((e) =>
          e instanceof ChangedMeanwhile
            ? new ApiError.ApiError({
                status: 409,
                type: "invalid_request_error",
                code: "web_search_changed",
                message: e.message,
                headers: NO_STORE
              })
            : e instanceof SecretKeyError
              ? new ApiError.ApiError({
                  status: 409,
                  type: "invalid_request_error",
                  code: "secrets_key_unavailable",
                  message:
                    "LocalBase can’t encrypt the key, so nothing was saved. Ask whoever runs LocalBase to run `local-base doctor`.",
                  headers: NO_STORE
                })
              : ApiError.serviceUnavailable("Configuration")
        )
      )
      const actor = yield* this.o.audit.auditActor
      for (const { id } of roles) yield* this.o.audit.changes.changed(ALLOWED.area, actor, { ...ALLOWED, targetId: id })
      const answer = {
        ...(chosen === undefined ? { address: null } : publicService(chosen)),
        ...tested,
        ...(roles.length > 0 ? { roles: roles.map(({ name }) => name) } : {}),
        ...(waiting ? { waiting } : {}),
        ...(nobody === undefined ? {} : { nobody }),
        // It names a role, which is for those who may change roles.
        ...(command === undefined || !managesAccess ? {} : { command })
      }
      return ApiError.json(200, answer, NO_STORE)
    })
    if (action === "clear") return yield* save(undefined, {})
    if (action !== "save" && action !== "test")
      return yield* ApiError.badRequest("The action is save, test or clear.", "action")
    const wanted = yield* Effect.fromResult(meant(given, kept)).pipe(
      Effect.mapError((e) => ApiError.badRequest(e.message, e.field))
    )
    const { chosen, found } = yield* tryService(this.o.store.sql, wanted).pipe(Effect.mapError(answered))
    const tested = { results: found.length, found: found.slice(0, SHOWN) }
    if (action === "save") return yield* save(chosen, tested)
    return ApiError.json(200, { ...publicService(chosen), ...tested }, NO_STORE)
  }).pipe(Effect.catchTag("ApiError", (e) => Effect.succeed(ApiError.toResponse(e))))

  /** POST /_localbase/web-search/query. */
  readonly query: Effect.Effect<Response, never, Request> = Effect.gen({ self: this }, function* () {
    const words = plainLine((yield* readQuery).query, Infinity)
    if (words === "" || words.length > MAX_WORDS)
      return yield* ApiError.badRequest(`Give 1 to ${MAX_WORDS} characters to search for.`, "query")
    const chosen = yield* this.kept(chosenService(this.o.store))
    if (chosen === undefined)
      return yield* answered(webError("web_search_not_configured", "Web search isn’t set up on this LocalBase."))
    const owner = ownerId(yield* this.o.caller)
    const found = yield* searchWith(this.o.store.sql, chosen, words, MAX_RESULTS).pipe(Effect.mapError(answered))
    const results = found.map((r) => ({ ...r, ref: this.refs.make(owner, r.url) }))
    return ApiError.json(200, { results }, NO_STORE)
  }).pipe(Effect.catchTag("ApiError", (e) => Effect.succeed(ApiError.toResponse(e))))

  /** POST /_localbase/web-search/page. */
  readonly page: Effect.Effect<Response, never, Request> = Effect.gen({ self: this }, function* () {
    const { ref, about } = yield* readRef
    if (!(yield* this.kept(this.o.store.setting(WEB_SEARCH_KEY))))
      return yield* answered(webError("web_search_not_configured", "Web search isn’t set up on this LocalBase."))
    const owner = ownerId(yield* this.o.caller)
    const url = this.refs.open(owner, ref)
    if (url === undefined)
      return yield* answered(
        webError(
          "web_page_not_a_result",
          "Only a page that your own recent searches found, or one that such a page links to, can be read. Search again."
        )
      )
    const page = yield* readPage(url).pipe(Effect.mapError(answered))
    const links = relatedLinks(page, start(about, MAX_ABOUT), MAX_LINKS, MAX_LIST)
    const answer = {
      url: page.url,
      title: page.title,
      text: page.text,
      cut: page.cut,
      list: page.list,
      links: links.map((l) => ({ ...l, ref: this.refs.make(owner, l.url) }))
    }
    return ApiError.json(200, answer, NO_STORE)
  }).pipe(Effect.catchTag("ApiError", (e) => Effect.succeed(ApiError.toResponse(e))))
}
