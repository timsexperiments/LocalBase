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
import { WEB_SEARCH_KEY } from "../store/settings.ts"
import { type Reason, webError, type WebSearchError } from "../websearch/errors.ts"
import { relatedLinks } from "../websearch/links.ts"
import { readPage } from "../websearch/page.ts"
import { Refs } from "../websearch/refs.ts"
import { ADDRESS_HELP, MAX_WORDS, search, searchAddress } from "../websearch/searxng.ts"
import { ALLOWED, setWebSearch } from "../websearch/setup.ts"
import { plainLine, start } from "../websearch/text.ts"
import { text } from "../shared/schema.ts"
import type { AuditHost } from "./audit.ts"
import * as ApiError from "./httpx/errors.ts"
import { utf8Text } from "./httpx/encode.ts"
import { bodyReader, readBounded } from "./httpx/json.ts"

type Request = HttpServerRequest.HttpServerRequest
type Response = HttpServerResponse.HttpServerResponse

export interface Options {
  readonly store: Pick<Store, "setting" | "sql">
  /** Where the sign-in settings are; "" for none. */
  readonly rootDir: string
  readonly caller: Effect.Effect<Principal, never, Request>
  readonly audit: Pick<AuditHost, "auditActor" | "changes">
}

const NO_STORE = { "cache-control": "no-store" }
/** Room for a reference to the longest address. */
const MAX_BODY = 8 << 10
/** What a test looks for: a word that every search engine finds and that says nothing. */
const TEST_WORDS = "wikipedia"

const STATUS: Readonly<Record<Reason, number>> = {
  web_search_not_configured: 409,
  web_search_unreachable: 502,
  web_search_no_json: 502,
  web_search_busy: 503,
  web_search_failed: 502,
  web_page_not_a_result: 400,
  web_page_blocked: 422,
  web_page_not_text: 422,
  web_page_failed: 422
}

const answered = (e: WebSearchError) =>
  new ApiError.ApiError({
    status: STATUS[e.code],
    type: STATUS[e.code] >= 500 ? "api_error" : "invalid_request_error",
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
const readSetup = body(Schema.Struct({ action: text, address: text }))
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

  private get address() {
    return this.o.store.setting(WEB_SEARCH_KEY).pipe(
      Effect.map((v) => v ?? ""),
      Effect.mapError(() => ApiError.serviceUnavailable("Configuration"))
    )
  }

  /** GET and POST /_localbase/web-search. */
  readonly setup: Effect.Effect<Response, never, Request> = Effect.gen({ self: this }, function* () {
    const { method } = yield* HttpServerRequest.HttpServerRequest
    if (method === "GET") return ApiError.json(200, { address: (yield* this.address) || null }, NO_STORE)
    const { action, address: given } = yield* readSetup
    const save = Effect.fnUntraced({ self: this }, function* (address: string) {
      const managesAccess = can(yield* this.o.caller, "access:manage")
      // Turning it off never waits on the sign-in settings: only who may search from now on does.
      const signIn = address === "" || this.o.rootDir === "" ? Effect.succeed(undefined) : loadAccess(this.o.rootDir)
      const { roles, waiting, nobody, command } = yield* Effect.flatMap(signIn, (cfg) =>
        setWebSearch(this.o.store.sql, address, managesAccess, cfg)
      ).pipe(Effect.mapError(() => ApiError.serviceUnavailable("Configuration")))
      const actor = yield* this.o.audit.auditActor
      for (const { id } of roles) yield* this.o.audit.changes.changed(ALLOWED.area, actor, { ...ALLOWED, targetId: id })
      const answer = {
        address: address || null,
        ...(roles.length > 0 ? { roles: roles.map(({ name }) => name) } : {}),
        ...(waiting ? { waiting } : {}),
        ...(nobody === undefined ? {} : { nobody }),
        // It names a role, which is for those who may change roles.
        ...(command === undefined || !managesAccess ? {} : { command })
      }
      return ApiError.json(200, answer, NO_STORE)
    })
    if (action === "clear") return yield* save("")
    if (action !== "save" && action !== "test")
      return yield* ApiError.badRequest("The action is save, test or clear.", "action")
    const address = searchAddress(given || (yield* this.address))
    if (address === undefined) return yield* ApiError.badRequest(ADDRESS_HELP, "address")
    const found = yield* search(address, TEST_WORDS).pipe(Effect.mapError(answered))
    if (action === "save") return yield* save(address)
    return ApiError.json(200, { address, results: found.length }, NO_STORE)
  }).pipe(Effect.catchTag("ApiError", (e) => Effect.succeed(ApiError.toResponse(e))))

  /** POST /_localbase/web-search/query. */
  readonly query: Effect.Effect<Response, never, Request> = Effect.gen({ self: this }, function* () {
    const words = plainLine((yield* readQuery).query, Infinity)
    if (words === "" || words.length > MAX_WORDS)
      return yield* ApiError.badRequest(`Give 1 to ${MAX_WORDS} characters to search for.`, "query")
    const address = yield* this.address
    if (address === "")
      return yield* answered(webError("web_search_not_configured", "Web search isn’t set up on this LocalBase."))
    const owner = ownerId(yield* this.o.caller)
    const found = yield* search(address, words).pipe(Effect.mapError(answered))
    const results = found.map((r) => ({ ...r, ref: this.refs.make(owner, r.url) }))
    return ApiError.json(200, { results }, NO_STORE)
  }).pipe(Effect.catchTag("ApiError", (e) => Effect.succeed(ApiError.toResponse(e))))

  /** POST /_localbase/web-search/page. */
  readonly page: Effect.Effect<Response, never, Request> = Effect.gen({ self: this }, function* () {
    const { ref, about } = yield* readRef
    if ((yield* this.address) === "")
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
