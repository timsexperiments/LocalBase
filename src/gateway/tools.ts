// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * People's own tools: the servers they add, and the calls Chat makes to them. What goes into a call and
 * what comes out is in the answer to whoever asked and nowhere else: no log, span or error may hold it.
 */
import { Effect, Schema } from "effect"
import { HttpServerRequest, type HttpServerResponse } from "effect/http"
import { can, ownerId, type Principal } from "../auth/auth.ts"
import { toLower } from "../auth/web.ts"
import { isObject } from "../shared/guards.ts"
import { parse } from "../shared/json.ts"
import { flag, maybe, text, texts } from "../shared/schema.ts"
import { SecretKeyError } from "../secrets/keyfile.ts"
import type { SecretDatabase } from "../store/secrets.ts"
import { uuid } from "../store/keys.ts"
import {
  addToolServer,
  editToolServer,
  type Offered,
  type Owner,
  removeToolServer,
  saveOffered,
  type ServerFields,
  setOwnerEmail,
  setTool,
  type StoredServer,
  toolServers
} from "../store/tools.ts"
import { ADDRESS_HELP, namesOwnNetwork, toolAddress, validHeader, validSecret } from "../tools/address.ts"
import { type Definition, digest } from "../tools/definition.ts"
import type { Reason, ToolError } from "../tools/errors.ts"
import { type Listed, Mcp } from "../tools/mcp.ts"
import { plainLine } from "../websearch/text.ts"
import { pathOf } from "./browser/paths.ts"
import * as ApiError from "./httpx/errors.ts"
import { utf8Text } from "./httpx/encode.ts"
import { bodyReader, readBounded } from "./httpx/json.ts"

type Request = HttpServerRequest.HttpServerRequest
type Response = HttpServerResponse.HttpServerResponse

export interface Options {
  readonly store: SecretDatabase
  readonly caller: Effect.Effect<Principal, never, Request>
  /** For tests. */
  readonly mcp?: Mcp | undefined
}

const PATH = "/_localbase/tools"
const NO_STORE = { "cache-control": "no-store" }
export const MAX_SERVERS = 20
const MAX_NAME = 40
const MAX_BODY = 16 << 10
/** Room for a tool's inputs, which a model writes. */
const MAX_CALL = 256 << 10
/** How old a server's list may be before a call asks for it again, so that a changed tool is noticed. */
const FRESH_MS = 10 * 60 * 1000
const MAX_AT_ONCE = 6

const STATUS: Readonly<Record<Reason, number>> = {
  tool_server_unreachable: 502,
  tool_server_sign_in: 502,
  tool_server_refused: 502,
  tool_server_busy: 503,
  tool_server_failed: 502,
  tool_server_slow: 504
}

const refuse = (status: number, code: string, message: string) =>
  new ApiError.ApiError({
    status,
    type: status >= 500 ? "api_error" : "invalid_request_error",
    code,
    message,
    headers: NO_STORE
  })

/** Whoever may not reach the home network isn't told that an address leads there. */
const answered = (manages: boolean) => (e: ToolError) =>
  e.ownNetwork === true && manages
    ? refuse(
        422,
        "tool_server_own_network",
        "That address is on your own network. Choose “On my own network” to use it."
      )
    : refuse(STATUS[e.code], e.code, e.message)

const notAllowedHere = () =>
  refuse(
    403,
    "tool_server_own_network",
    "Only someone who manages this LocalBase can use a tool server on its own network."
  )

const body = <A, I>(schema: Schema.Codec<A, I>, limit = MAX_BODY) => {
  const read = bodyReader(schema)
  return Effect.gen(function* () {
    const sent = yield* readBounded(limit).pipe(
      Effect.mapError((e) => (e.aborted ? ApiError.clientClosed() : ApiError.invalidJson()))
    )
    if (sent.length > limit) return yield* ApiError.badRequest("That is more than a tool server takes here.")
    return read(utf8Text(sent)) ?? (yield* ApiError.invalidJson())
  })
}
const readNew = body(Schema.Struct({ name: text, address: text, own_network: flag, header: text, secret: text }))
const readEdit = body(
  Schema.Struct({
    name: maybe(Schema.String),
    address: maybe(Schema.String),
    own_network: maybe(Schema.Boolean),
    header: maybe(Schema.String),
    secret: maybe(Schema.String)
  })
)
const readReady = body(Schema.Struct({ servers: texts }))
const readChoice = body(
  Schema.Struct({ tool: text, digest: text, on: maybe(Schema.Boolean), always: maybe(Schema.Boolean) })
)
const readCall = body(
  Schema.Struct({
    tool: text,
    digest: text,
    arguments: Schema.Record(Schema.String, Schema.Unknown),
    approved: flag
  }),
  MAX_CALL
)

const offered = ({ tools, leftOut }: Listed): Offered => ({
  leftOut,
  tools: tools.map((t) => ({ name: t.name, definition: JSON.stringify(t), digest: digest(t) }))
})

/** What was kept of a tool, or undefined when it can't be read back. */
const kept = (json: string): Definition | undefined => {
  const v = parse(json)
  if (v._tag === "Failure" || !isObject(v.success)) return undefined
  const d = v.success as unknown as Definition
  return typeof d.name === "string" && isObject(d.inputs) ? d : undefined
}

const shown = (s: StoredServer) => ({
  id: s.id,
  name: s.name,
  address: s.address,
  own_network: s.ownNetwork,
  header: s.header,
  has_secret: s.secret !== "",
  checked_at: s.checkedAt,
  left_out: s.leftOut,
  tools: s.tools.flatMap((t) => {
    const d = kept(t.definition)
    if (d === undefined) return []
    return {
      ...d,
      digest: t.digest,
      on: t.on,
      state: t.seen === "" ? "new" : t.seen === t.digest ? "known" : "changed",
      // What its server marks as changing things asks each time, whatever was allowed.
      always_asks: d.marked === "changes",
      allowed: d.marked !== "changes" && t.allowed === t.digest
    }
  })
})

/** The id in a path under /_localbase/tools/. */
const idOf = (r: Request) =>
  pathOf(r.url)
    .slice(PATH.length + 1)
    .split("/")[0] ?? ""

export class Tools {
  private readonly mcp: Mcp
  /** How many requests each person has waiting. */
  private readonly waiting = new Map<string, number>()

  constructor(private readonly o: Options) {
    this.mcp = o.mcp ?? new Mcp()
  }

  private stored<A>(read: Effect.Effect<A, unknown>) {
    return read.pipe(
      Effect.mapError((e) =>
        e instanceof SecretKeyError
          ? refuse(
              409,
              "secrets_key_unavailable",
              "LocalBase can’t encrypt the secret, so it wasn’t saved. Ask whoever runs LocalBase to run `local-base doctor`."
            )
          : ApiError.serviceUnavailable("The tool list")
      )
    )
  }

  private readonly who = Effect.fnUntraced({ self: this }, function* () {
    const caller = yield* this.o.caller
    const { issuer = "", subject = "", verifiedEmail = "" } = caller.identity ?? {}
    const person: Owner = { id: ownerId(caller), issuer, subject, email: toLower(verifiedEmail) }
    return { person, owner: person.id, manages: can(caller, "system:manage") }
  })

  private readonly servers = Effect.fnUntraced({ self: this }, function* (person: Owner) {
    const have = yield* this.stored(toolServers(this.o.store, person.id))
    if (have.some((s) => s.email !== person.email)) yield* this.stored(setOwnerEmail(this.o.store.sql, person))
    return have
  })

  private readonly server = Effect.fnUntraced({ self: this }, function* (owner: string, id: string) {
    const [found] = yield* this.stored(toolServers(this.o.store, owner, id))
    return found ?? (yield* refuse(404, "tool_server_not_found", "There is no tool server of yours by that id."))
  })

  /** Keeps one person from filling the gateway with requests that wait on a slow server. */
  private atOnce<A, R>(
    owner: string,
    work: Effect.Effect<A, ApiError.ApiError, R>
  ): Effect.Effect<A, ApiError.ApiError, R> {
    return Effect.suspend((): Effect.Effect<A, ApiError.ApiError, R> => {
      const n = this.waiting.get(owner) ?? 0
      if (n >= MAX_AT_ONCE)
        return Effect.fail(
          refuse(429, "tools_busy", "Too many of your tools are being used at once. Try again shortly.")
        )
      this.waiting.set(owner, n + 1)
      return work.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            const left = (this.waiting.get(owner) ?? 1) - 1
            if (left > 0) this.waiting.set(owner, left)
            else this.waiting.delete(owner)
          })
        )
      )
    })
  }

  /** Checks what a person typed, and turns a server on their own network away from who may not reach it. */
  private readonly checked = Effect.fnUntraced({ self: this }, function* (f: ServerFields, manages: boolean) {
    const name = plainLine(f.name, Infinity)
    if (name === "" || name.length > MAX_NAME)
      return yield* ApiError.badRequest(`Give a name of 1 to ${MAX_NAME} characters.`, "name")
    const address = toolAddress(f.address)
    if (address === undefined) return yield* ApiError.badRequest(ADDRESS_HELP, "address")
    if (f.ownNetwork && !manages) return yield* notAllowedHere()
    const local = namesOwnNetwork(address)
    if (local && !manages)
      return yield* refuse(
        502,
        "tool_server_unreachable",
        "The tool server can’t be reached. Check its address and that it is running."
      )
    const ownNetwork = f.ownNetwork || local
    if (!ownNetwork && !address.startsWith("https:"))
      return yield* ApiError.badRequest("A tool server on the internet needs an https:// address.", "address")
    if (f.header !== "" && !validHeader(f.header))
      return yield* ApiError.badRequest("That header’s name can’t be used. Try one like X-Api-Key.", "header")
    if (f.header !== "" && f.secret === "")
      return yield* ApiError.badRequest("Give the secret that goes in the header.", "secret")
    if (f.secret !== "" && !validSecret(f.secret))
      return yield* ApiError.badRequest("The secret can hold only letters, digits and signs, on one line.", "secret")
    return { name, address, ownNetwork, header: f.header, secret: f.secret } satisfies ServerFields
  })

  private readonly listed = Effect.fnUntraced(
    { self: this },
    function* (owner: string, manages: boolean, server: ServerFields & { readonly id: string }) {
      if (server.ownNetwork && !manages) return yield* notAllowedHere()
      return offered(yield* this.atOnce(owner, this.mcp.list(server).pipe(Effect.mapError(answered(manages)))))
    }
  )

  /** Asks a server for its tools again, and gives it with what it offers now. */
  private readonly refreshed = Effect.fnUntraced(
    { self: this },
    function* (owner: string, manages: boolean, server: StoredServer) {
      const now = yield* this.listed(owner, manages, server)
      yield* this.stored(saveOffered(this.o.store.sql, owner, server, now))
      return yield* this.server(owner, server.id)
    }
  )

  private fresh(owner: string, manages: boolean, server: StoredServer) {
    if (server.ownNetwork && !manages) return Effect.fail(notAllowedHere())
    const age = Date.now() - Date.parse(server.checkedAt)
    return age >= 0 && age < FRESH_MS ? Effect.succeed(server) : this.refreshed(owner, manages, server)
  }

  private answer<R>(work: Effect.Effect<unknown, ApiError.ApiError, R>): Effect.Effect<Response, never, R> {
    return work.pipe(
      Effect.map((v) => ApiError.json(200, v, NO_STORE)),
      Effect.catchTag("ApiError", (e) => Effect.succeed(ApiError.toResponse(e)))
    )
  }

  /** GET and POST /_localbase/tools. */
  readonly collection: Effect.Effect<Response, never, Request> = this.answer(
    Effect.gen({ self: this }, function* () {
      const { method } = yield* HttpServerRequest.HttpServerRequest
      const { person, owner, manages } = yield* this.who()
      const have = yield* this.servers(person)
      if (method === "GET") return { servers: have.map(shown), own_network: manages, most_servers: MAX_SERVERS }
      const { own_network: ownNetwork, ...given } = yield* readNew
      if (have.length >= MAX_SERVERS)
        return yield* ApiError.badRequest(
          `You have ${MAX_SERVERS} tool servers, the most there can be. Remove one first.`
        )
      const id = uuid()
      const fields = yield* this.checked({ ...given, ownNetwork }, manages)
      const now = yield* this.listed(owner, manages, { ...fields, id })
      yield* this.stored(addToolServer(this.o.store, person, id, fields, now))
      return shown(yield* this.server(owner, id))
    })
  )

  /** PATCH and DELETE /_localbase/tools/{id}. */
  readonly one: Effect.Effect<Response, never, Request> = this.answer(
    Effect.gen({ self: this }, function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const { owner, manages } = yield* this.who()
      const server = yield* this.server(owner, idOf(request))
      if (request.method === "DELETE") {
        yield* this.stored(removeToolServer(this.o.store.sql, owner, server.id))
        // Only where it may still go: someone who can't use the server can remove it.
        if (manages || !server.ownNetwork) yield* this.mcp.forget(server)
        return { removed: true }
      }
      const given = yield* readEdit
      const address = given.address === undefined ? server.address : (toolAddress(given.address) ?? given.address)
      const moved = toolAddress(address) !== undefined && new URL(address).origin !== new URL(server.address).origin
      if (moved && server.secret !== "" && given.secret === undefined)
        return yield* ApiError.badRequest(
          "The secret belongs to the old address. Type it again to send it to the new one, or choose no secret.",
          "secret"
        )
      const secret = given.secret ?? server.secret
      const fields: ServerFields = {
        name: given.name ?? server.name,
        address,
        ownNetwork: given.own_network ?? (address === server.address && server.ownNetwork),
        header: secret === "" ? "" : (given.header ?? server.header),
        secret
      }
      const renamed =
        address === server.address &&
        fields.ownNetwork === server.ownNetwork &&
        fields.header === server.header &&
        secret === server.secret
      const next = renamed
        ? { ...server, name: plainLine(fields.name, Infinity) }
        : yield* this.checked(fields, manages)
      if (renamed && (next.name === "" || next.name.length > MAX_NAME))
        return yield* ApiError.badRequest(`Give a name of 1 to ${MAX_NAME} characters.`, "name")
      // A session begun with the old secret, or elsewhere, isn't this server's any more.
      if (!renamed && (manages || !server.ownNetwork)) yield* this.mcp.forget(server)
      const now = renamed ? undefined : yield* this.listed(owner, manages, { ...next, id: server.id })
      yield* this.stored(editToolServer(this.o.store, owner, server.id, next, now))
      return shown(yield* this.server(owner, server.id))
    })
  )

  /** POST /_localbase/tools/{id}/refresh. */
  readonly refresh: Effect.Effect<Response, never, Request> = this.answer(
    Effect.gen({ self: this }, function* () {
      const { owner, manages } = yield* this.who()
      const server = yield* this.server(owner, idOf(yield* HttpServerRequest.HttpServerRequest))
      return shown(yield* this.refreshed(owner, manages, server))
    })
  )

  /** PATCH /_localbase/tools/{id}/tool. */
  readonly choose: Effect.Effect<Response, never, Request> = this.answer(
    Effect.gen({ self: this }, function* () {
      const { owner } = yield* this.who()
      const server = yield* this.server(owner, idOf(yield* HttpServerRequest.HttpServerRequest))
      const { tool: name, digest: saw, on, always } = yield* readChoice
      if ((on === undefined) === (always === undefined))
        return yield* ApiError.badRequest("Say whether the tool is on, or whether it always runs.")
      const tool = yield* this.tool(server, name, saw)
      if (always === true && tool.always_asks)
        return yield* ApiError.badRequest("Its server marks this tool as changing things, so it always asks.", "always")
      yield* this.stored(setTool(this.o.store.sql, server.id, name, saw, { on, always }))
      return shown(yield* this.server(owner, server.id))
    })
  )

  /** A server's tool, as long as it is still what the person saw. */
  private readonly tool = Effect.fnUntraced(
    { self: this },
    function* (server: StoredServer, name: string, saw: string) {
      const tool = shown(server).tools.find((t) => t.name === name)
      if (tool === undefined)
        return yield* refuse(409, "tool_gone", "The tool server doesn’t offer this tool any more.")
      if (tool.digest !== saw)
        return yield* refuse(409, "tool_changed", "The tool’s description or inputs have changed. Look at it again.")
      return tool
    }
  )

  /** POST /_localbase/tools/ready: the tools of the servers a chat uses, asked for again when they are old. */
  readonly ready: Effect.Effect<Response, never, Request> = this.answer(
    Effect.gen({ self: this }, function* () {
      const { person, owner, manages } = yield* this.who()
      const wanted = new Set((yield* readReady).servers)
      const mine = (yield* this.servers(person)).filter((s) => wanted.has(s.id))
      const servers = yield* Effect.forEach(
        mine,
        (s) =>
          this.fresh(owner, manages, s).pipe(
            Effect.map(shown),
            Effect.catchTag("ApiError", (e) =>
              Effect.succeed({ id: s.id, name: s.name, error: { code: e.code, message: e.message } })
            )
          ),
        { concurrency: 3 }
      )
      return { servers }
    })
  )

  /** POST /_localbase/tools/{id}/call. */
  readonly call: Effect.Effect<Response, never, Request> = this.answer(
    Effect.gen({ self: this }, function* () {
      const { owner, manages } = yield* this.who()
      const known = yield* this.server(owner, idOf(yield* HttpServerRequest.HttpServerRequest))
      const { tool: name, digest: saw, arguments: args, approved } = yield* readCall
      const server = yield* this.fresh(owner, manages, known)
      const tool = yield* this.tool(server, name, saw)
      if (!tool.on) return yield* refuse(409, "tool_off", "This tool is turned off.")
      if (!approved && !tool.allowed)
        return yield* refuse(409, "tool_needs_approval", "This tool runs only when you allow it.")
      if (approved) yield* this.stored(setTool(this.o.store.sql, server.id, name, saw, {}))
      return yield* this.atOnce(owner, this.mcp.call(server, tool, args).pipe(Effect.mapError(answered(manages))))
    })
  )
}
