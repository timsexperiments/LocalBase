// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Research for Chat: one at a time for a person, on this computer's own model and search service. It goes
 * on without the page that asked for it. What is asked, searched, read and written is in the answers to its
 * owner and in its own file until it is deleted: no log, span or error may hold it.
 */
import { randomBytes } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import { Deferred, Effect, Exit, Fiber, Result, Schema, Semaphore } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import type { Principal } from "../auth/auth.ts"
import { parseQuery } from "../auth/web.ts"
import { AskError, type Model, type Question } from "../research/ask.ts"
import { LIMITS, type Limits, MAX_PART, MAX_QUESTION } from "../research/limits.ts"
import { makePlan, run, type World } from "../research/loop.ts"
import { Record, type State } from "../research/state.ts"
import { plainPart } from "../research/steps.ts"
import { FileSystemError, isNotExist, readOwnedRegular } from "../safefile/safefile.ts"
import { isObject } from "../shared/guards.ts"
import { parse } from "../shared/json.ts"
import { jsonReader, text, texts, whole } from "../shared/schema.ts"
import type { SecretDatabase } from "../store/secrets.ts"
import { type Chosen, chosenService, leftToday, limitReached, searchWith } from "../websearch/chosen.ts"
import type { WebSearchError } from "../websearch/errors.ts"
import { type LinkedPage, readLinkedPage } from "../websearch/page.ts"
import type { Found, Kind } from "../websearch/service.ts"
import { plainLine, visible } from "../websearch/text.ts"
import { pathOf } from "./browser/paths.ts"
import { utf8Text } from "./httpx/encode.ts"
import * as ApiError from "./httpx/errors.ts"
import { bodyReader, readBounded } from "./httpx/json.ts"
import { CurrentPrincipal } from "./httpx/principal.ts"
import type { CallResult } from "./inprocess.ts"
import { CheckpointStore } from "./runs/store.ts"

type Request = HttpServerRequest.HttpServerRequest
type Response = HttpServerResponse.HttpServerResponse

export interface Options {
  readonly store: SecretDatabase
  readonly owner: Effect.Effect<string, never, Request>
  /** Whether the caller holds a permission. */
  readonly holds: (permission: string) => Effect.Effect<boolean>
  /** Whether who asked for a research still holds permissions. Fails when that can't be looked up. */
  readonly still: (as: Principal | undefined, permissions: ReadonlyArray<string>) => Effect.Effect<boolean, unknown>
  /** Asks the gateway's own /v1/chat/completions as somebody. */
  readonly chat: (as: Principal | undefined, body: Uint8Array) => Effect.Effect<CallResult>
  /** Tokens a request to the model has room for, or 0 when that isn't known. */
  readonly context: (model: string) => Effect.Effect<number>
  /** Where each research keeps its file; "" for nowhere. */
  readonly dir: string
  /** For tests. */
  readonly limits?: Partial<Limits> | undefined
  readonly searchGapMs?: number | undefined
  readonly waitMs?: number | undefined
  readonly search?:
    ((service: Chosen, words: string) => Effect.Effect<ReadonlyArray<Found>, WebSearchError>) | undefined
  readonly read?: ((address: string) => Effect.Effect<LinkedPage, WebSearchError>) | undefined
  readonly now?: (() => number) | undefined
}

const PATH = "/_localbase/research"
const NO_STORE = { "cache-control": "no-store" }
const MAX_BODY = 64 << 10
const MAX_CHAT = 4000
const ACTIVE_TOTAL = 4
const KEPT_PER_OWNER = 5
/** Long enough to come back the next day. */
const KEPT_MS = 24 * 60 * 60_000
const SWEEP_MS = 10 * 60_000
/** Between two searches, whoever they are for: search engines block who asks too fast. Pages are read meanwhile. */
const SEARCH_GAP_MS = 20_000
/** Results taken from a search: more than Chat takes, so that fewer searches are needed. */
const MAX_FOUND = 20
/** More of a page than Chat hands a model whole: only the parts on the question go into a request. */
const MAX_PAGE_TEXT = 120_000
const SMALLEST_CONTEXT = 4096
const ASK_TIMEOUT_MS = 6 * 60_000
/** For a model that others use, or that has no memory to start in. */
const MOST_WAITING_MS = 10 * 60_000
const WAIT_MS = 4000
/** Looks at a database that doesn't answer before a research ends. */
const MOST_LOOKS = 15
/** Answers in a row that say the engine is broken. */
const MANY_BROKEN = 4

const PERMISSIONS = ["web:search", "inference:chat"]
const gone = (message: string) => new AskError({ reason: "gone", message })

const refuse = (status: number, code: string, message: string) =>
  new ApiError.ApiError({
    status,
    type: status === 429 ? "rate_limit_error" : "invalid_request_error",
    code,
    message,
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
const readNew = body(Schema.Struct({ question: text, context: text, model: text, first_source: whole }))
const readStart = body(Schema.Struct({ parts: texts }))
const readRecord = jsonReader(Record)

/** Whether a record's parts fit together, as what works on it takes for granted. */
const sound = ({ sources, notes, parts }: Record) => {
  const known = new Set(sources.map((s) => s.n))
  return (
    known.size === sources.length &&
    sources.every((s) => s.copyOf === 0 || known.has(s.copyOf)) &&
    notes.every((n) => known.has(n.source) && parts[n.part] !== undefined)
  )
}

const writtenAt = (path: string): number | undefined => {
  try {
    return fs.lstatSync(path).mtimeMs
  } catch {
    return undefined
  }
}

interface Job {
  readonly state: State
  /** Grows with each change, over restarts too. */
  version: number
  /** What works on it, or undefined. */
  fiber: Fiber.Fiber<void> | undefined
  finish: Deferred.Deferred<void>
  /** How many searches its service could still be sent that day, when it last began a step. Undefined for any number. */
  left: number | undefined
}

const ACTIVE = ["planning", "looking", "writing"]
const active = (j: Job) => ACTIVE.includes(j.state.status)

/** The text of a chat completion, or undefined. */
const answerIn = (sent: Uint8Array): string | undefined => {
  const v = parse(utf8Text(sent))
  const choices = v._tag === "Success" && isObject(v.success) ? v.success["choices"] : undefined
  const message: unknown = Array.isArray(choices) && isObject(choices[0]) ? choices[0]["message"] : undefined
  const content = isObject(message) ? message["content"] : undefined
  return typeof content === "string" ? content : undefined
}

const errorIn = (sent: Uint8Array): { readonly code: string; readonly message: string } => {
  const v = parse(utf8Text(sent))
  const e = v._tag === "Success" && isObject(v.success) ? v.success["error"] : undefined
  const { code, message } = isObject(e) ? e : {}
  return { code: typeof code === "string" ? code : "", message: typeof message === "string" ? message : "" }
}

export class Research {
  private readonly jobs = new Map<string, Job>()
  private readonly files = new CheckpointStore()
  /** Files that couldn't be read at the start, and when each was written (epoch ms). */
  private readonly unread = new Map<string, number>()
  private readonly searching = Semaphore.makeUnsafe(1)
  private readonly limits: Limits
  private readonly now: () => number
  private readonly sweeper: ReturnType<typeof setInterval>
  private lastSearch = 0
  private closing = false

  private constructor(private readonly o: Options) {
    this.limits = { ...LIMITS, ...o.limits }
    this.now = o.now ?? Date.now
    this.sweeper = setInterval(() => this.sweep(), SWEEP_MS)
    this.sweeper.unref()
  }

  static make(o: Options): Effect.Effect<Research> {
    const self = new Research(o)
    return Effect.as(self.restore, self)
  }

  /** Reads back what a gateway before this one left. What it was working on has stopped. */
  private get restore() {
    const { dir } = this.o
    return Effect.gen({ self: this }, function* () {
      if (dir === "") return
      const codes = new Set<string>()
      let names: Array<string> = []
      try {
        names = fs.readdirSync(dir)
      } catch (e) {
        const { code } = FileSystemError.from(dir, e)
        if (code !== "ENOENT") codes.add(code)
      }
      const now = this.now()
      for (const name of names) {
        const path = join(dir, name)
        const bytes = yield* Effect.result(readOwnedRegular(path))
        if (bytes._tag === "Failure" && bytes.failure._tag === "FileSystemError") {
          // It may be readable the next time.
          if (isNotExist(bytes.failure)) continue
          codes.add(bytes.failure.code)
          this.unread.set(path, Math.min(writtenAt(path) ?? now, now))
          continue
        }
        const read = bytes._tag === "Success" ? Result.getOrUndefined(readRecord(bytes.success)) : undefined
        if (read === undefined || read.id + ".json" !== name || read.owner === "" || !sound(read)) {
          this.files.remove(path)
          continue
        }
        // With a clock that was set back, one from the future would be kept until then.
        const endedAt = Math.min(read.endedAt, now)
        const startedAt = Math.min(read.startedAt, endedAt || now)
        const state = { ...read, createdAt: Math.min(read.createdAt, now), startedAt, endedAt } as State
        const j = this.hold(state)
        if (active(j)) {
          state.status = state.parts.length === 0 ? "failed" : "stopped"
          state.error = "LocalBase restarted while this was going."
          state.interrupted = true
          state.endedAt = this.now()
          this.touch(j)
        }
      }
      if (codes.size > 0)
        yield* Effect.logWarning("Some of the kept research can't be read.").pipe(
          Effect.annotateLogs({ event: "research.unreadable", category: "run", codes: [...codes].join(",") })
        )
      this.sweep()
    })
  }

  private hold(state: State): Job {
    const j: Job = {
      state,
      version: this.now(),
      fiber: undefined,
      finish: Deferred.makeUnsafe<void>(),
      left: undefined
    }
    this.jobs.set(state.id, j)
    return j
  }

  private path(j: Job) {
    return join(this.o.dir, j.state.id + ".json")
  }

  private touch(j: Job) {
    j.version = Math.max(this.now(), j.version + 1)
    if (this.o.dir === "" || this.jobs.get(j.state.id) !== j) return
    try {
      fs.mkdirSync(this.o.dir, { recursive: true, mode: 0o700 })
      this.files.write(this.path(j), JSON.stringify(j.state))
    } catch {
      // It goes on from memory.
    }
  }

  private drop(j: Job) {
    this.jobs.delete(j.state.id)
    if (this.o.dir !== "") this.files.remove(this.path(j))
  }

  private sweep() {
    const old = this.now() - KEPT_MS
    for (const j of [...this.jobs.values()])
      if (!active(j) && (j.state.endedAt || j.state.createdAt) < old) this.drop(j)
    for (const [path, written] of this.unread)
      if (written < old) {
        this.unread.delete(path)
        this.files.remove(path)
      }
  }

  private mine(owner: string): Array<Job> {
    return [...this.jobs.values()]
      .filter((j) => j.state.owner === owner)
      .sort((a, b) => b.state.createdAt - a.state.createdAt)
  }

  /** The caller's research that the path names. Another's is as unknown as a missing one. */
  private readonly named = Effect.gen({ self: this }, function* () {
    this.sweep()
    const req = yield* HttpServerRequest.HttpServerRequest
    const id = pathOf(req.url)
      .slice(PATH.length + 1)
      .split("/")[0]
    const j = this.jobs.get(id ?? "")
    if (j === undefined || j.state.owner !== (yield* this.o.owner))
      return yield* refuse(404, "research_not_found", "This research isn’t here any more.")
    return j
  })

  private view(j: Job) {
    const s = j.state
    const { limits } = this
    const until = s.endedAt || this.now()
    return {
      id: s.id,
      object: "localbase.research",
      version: j.version,
      status: s.status,
      model: s.model,
      question: s.question,
      parts: s.parts.map((p) => p.question),
      first_searches: s.parts.map((p) => p.searches),
      level: s.level,
      doing: s.status === "looking" ? s.doing : "",
      steps: s.steps,
      unanswered: s.unanswered,
      sources: s.sources.map(({ n, url, title, date }) => ({ n, url, title, date })),
      searches: s.steps.filter((x) => x.kind === "search").length,
      pages: s.steps.filter((x) => x.kind === "page" && x.error === "").length,
      notes: s.notes.length,
      most: {
        parts: limits.parts,
        searches: Math.min(limits.searches, j.left ?? Infinity),
        pages: limits.pages,
        ...(j.left === undefined ? {} : { searches_left_today: j.left })
      },
      report: s.report,
      error: s.error,
      delivered: s.delivered,
      // What was found can still be written up.
      can_write: (s.status === "stopped" || s.status === "failed") && s.notes.length > 0,
      created_at: s.createdAt,
      elapsed_ms: s.startedAt === 0 ? 0 : Math.max(0, until - s.startedAt)
    }
  }

  private answer(j: Job, status = 200) {
    return ApiError.json(status, this.view(j), NO_STORE)
  }

  private log(j: Job, message: string) {
    const s = j.state
    const { searches, pages, notes, elapsed_ms } = this.view(j)
    const counts = { searches, pages, notes, sources: s.sources.length, level: s.level, duration_ms: elapsed_ms }
    return Effect.logInfo(message).pipe(
      Effect.annotateLogs({
        event: "research." + s.status,
        category: "run",
        research_id: s.id,
        owner: s.owner,
        model_id: s.model,
        status: s.status,
        ...counts
      })
    )
  }

  /** Asks the model as the person who asked for the research, and waits while it is busy. */
  private model(name: string, as: Principal | undefined, context: number): Model {
    const { chat } = this.o
    let broken = 0
    const once = (q: Question) => {
      const { schema } = q
      const request = {
        model: name,
        messages: [
          { role: "system", content: q.system },
          { role: "user", content: q.user }
        ],
        max_tokens: q.maxTokens,
        temperature: 0.2,
        stream: false,
        chat_template_kwargs: { enable_thinking: false },
        reasoning_budget_tokens: 0,
        ...(schema === undefined
          ? {}
          : { response_format: { type: "json_schema", json_schema: { name: "answer", schema } } })
      }
      return chat(as, new TextEncoder().encode(JSON.stringify(request))).pipe(Effect.timeoutOption(ASK_TIMEOUT_MS))
    }
    const wait = Effect.sleep(this.waitMs)
    const failed = (reason: AskError["reason"], message: string) => new AskError({ reason, message })
    const ask = (q: Question) =>
      Effect.gen({ self: this }, function* () {
        const began = this.now()
        for (;;) {
          yield* this.allowed(as)
          const got = yield* once(q)
          if (got._tag === "None") return yield* failed("refused", "The model took too long to answer.")
          const { status, body: sent } = got.value
          if (status === 200) {
            const said = answerIn(sent)
            broken = 0
            return said ?? (yield* failed("refused", "The model gave no answer."))
          }
          const { code, message } = errorIn(sent)
          if (status === 429 || status === 503) {
            if (this.now() - began > MOST_WAITING_MS)
              return yield* failed("gone", message || "The model was busy for too long.")
            yield* wait
            continue
          }
          if (code === "context_length_exceeded") return yield* failed("long", message)
          // With no schema left to blame, 422 is about the model: it never fits here.
          const never = [401, 403, 404].includes(status) || (status === 422 && q.schema === undefined)
          const over = never || ++broken >= MANY_BROKEN
          return yield* failed(over ? "gone" : "refused", message || "The model can’t be asked right now.")
        }
      })
    return { ask, context }
  }

  private get waitMs() {
    return this.o.waitMs ?? WAIT_MS
  }

  /** What a lookup finds. One that fails is tried again for a while, since it decides nothing. */
  private looked<A>(lookup: Effect.Effect<A, unknown>) {
    return Effect.gen({ self: this }, function* () {
      for (let looks = 1; ; looks++) {
        const found = yield* Effect.result(lookup)
        if (found._tag === "Success") return found.success
        if (looks >= MOST_LOOKS) return yield* gone("LocalBase can’t read its settings right now.")
        yield* Effect.sleep(this.waitMs)
      }
    })
  }

  /** Ends a research once the person or key it is for may not do it any more. */
  private allowed(as: Principal | undefined) {
    return Effect.flatMap(this.looked(this.o.still(as, PERMISSIONS)), (still) =>
      still ? Effect.void : gone("Whoever asked for this research may no longer do research on this LocalBase.")
    )
  }

  /** The search service, for a search or a page of a research. Without one it ends. */
  private web(as: Principal | undefined) {
    return Effect.gen({ self: this }, function* () {
      yield* this.allowed(as)
      const chosen = yield* this.looked(chosenService(this.o.store))
      return chosen ?? (yield* gone("Web search was turned off on this LocalBase."))
    })
  }

  /** The search service for a research that is about to go on, and what it may still be sent today. */
  private readonly service = Effect.gen({ self: this }, function* () {
    const chosen = yield* chosenService(this.o.store)
    const left = chosen === undefined ? undefined : yield* leftToday(this.o.store.sql, chosen)
    return { chosen, left }
  }).pipe(Effect.mapError(() => ApiError.serviceUnavailable("Configuration")))

  private readonly noneLeft = () => refuse(429, "web_search_limit", limitReached().message)

  /** One search at a time in the whole gateway, with a pause between. */
  private readonly find = (as: Principal | undefined, words: string, kind: Kind | undefined) =>
    this.searching.withPermit(
      Effect.gen({ self: this }, function* () {
        const gap = this.lastSearch + (this.o.searchGapMs ?? SEARCH_GAP_MS) - this.now()
        if (gap > 0) yield* Effect.sleep(gap)
        const chosen = yield* this.web(as)
        return yield* (
          this.o.search?.(chosen, words) ?? searchWith(this.o.store.sql, chosen, words, MAX_FOUND, kind)
        ).pipe(Effect.ensuring(Effect.sync(() => (this.lastSearch = this.now()))))
      })
    )

  /** Works on a research on a fiber of its own, and settles how it ended. */
  private work(j: Job, ended: State["status"], job: (w: World) => Effect.Effect<void, AskError>) {
    const s = j.state
    const changed = Effect.sync(() => this.touch(j))
    return Effect.gen({ self: this }, function* () {
      const as = yield* CurrentPrincipal
      const read = this.o.read ?? ((address: string) => readLinkedPage(address, MAX_PAGE_TEXT))
      // All that takes time is on the fiber, where a stop reaches it.
      const going = Effect.gen({ self: this }, function* () {
        const context = (yield* this.o.context(s.model)) || SMALLEST_CONTEXT
        yield* job({
          model: this.model(s.model, as, context),
          search: (words, kind) => this.find(as, words, kind),
          read: (address) => Effect.andThen(this.web(as), read(address)),
          limits: { ...this.limits, searches: Math.min(this.limits.searches, j.left ?? Infinity) },
          changed
        })
      })
      const settle = (exit: Exit.Exit<void, AskError>) => {
        const failure = Exit.isFailure(exit) ? exit.cause.reasons.find((r) => r._tag === "Fail")?.error : undefined
        const stopped = Exit.hasInterrupts(exit)
        s.status = Exit.isSuccess(exit) ? ended : stopped ? "stopped" : "failed"
        if (this.closing && stopped) {
          s.interrupted = true
          s.error = "LocalBase restarted while this was going."
        } else if (s.status === "failed") s.error = failure?.message ?? "Something went wrong."
        if (s.status !== "planned") s.endedAt = this.now()
        j.fiber = undefined
        this.touch(j)
        return this.log(j, "Research ended a step.")
      }
      const working = going.pipe(
        Effect.onExit(settle),
        Effect.exit,
        Effect.asVoid,
        Effect.withSpan("localbase.research", { root: true, attributes: { "localbase.research.id": s.id } })
      )
      this.touch(j)
      j.fiber = yield* Effect.forkDetach(working)
      yield* this.log(j, "Research began a step.")
    }).pipe(Effect.uninterruptible)
  }

  private full(owner: string) {
    const going = [...this.jobs.values()].filter(active)
    if (going.some((j) => j.state.owner === owner))
      return refuse(409, "research_running", "A research of yours is still going. Finish or stop it first.")
    if (going.length >= ACTIVE_TOTAL)
      return refuse(429, "research_busy", "Others are using research right now. Try again in a while.")
    return undefined
  }

  private halt(j: Job) {
    return j.fiber === undefined ? Effect.void : Effect.asVoid(Fiber.interrupt(j.fiber))
  }

  private handled<R>(answer: Effect.Effect<Response, ApiError.ApiError, R>) {
    return answer.pipe(Effect.catchTag("ApiError", (e) => Effect.succeed(ApiError.toResponse(e))))
  }

  /** GET and POST /_localbase/research. */
  readonly collection: Effect.Effect<Response, never, Request> = this.handled(
    Effect.gen({ self: this }, function* () {
      this.sweep()
      const { method } = yield* HttpServerRequest.HttpServerRequest
      const owner = yield* this.o.owner
      if (method === "GET") {
        const data = this.mine(owner).map((j) => {
          const { id, version, status, question, delivered, created_at, elapsed_ms } = this.view(j)
          return { id, version, status, question, delivered, created_at, elapsed_ms }
        })
        return ApiError.json(200, { object: "list", data }, NO_STORE)
      }
      const given = yield* readNew
      const question = visible(given.question).trim()
      if (question === "" || question.length > MAX_QUESTION)
        return yield* ApiError.badRequest(`Give a question of 1 to ${MAX_QUESTION} characters.`, "question")
      if (given.model === "" || given.model.length > 200)
        return yield* ApiError.badRequest("Name the model that does the research.", "model")
      if (given.first_source < 0 || given.first_source > 9000)
        return yield* ApiError.badRequest("The first source’s number is 1 to 9000.", "first_source")
      if (!(yield* this.o.holds("inference:chat"))) return yield* yield* ApiError.forbiddenHere
      const { chosen, left } = yield* this.service
      if (chosen === undefined)
        return yield* refuse(409, "web_search_not_configured", "Web search isn’t set up on this LocalBase.")
      if (left === 0) return yield* this.noneLeft()
      if (this.closing) return yield* ApiError.serviceUnavailable("Gateway")
      const full = this.full(owner)
      if (full !== undefined) return yield* full
      const [...others] = this.mine(owner)
      // A plan nobody started is replaced by the next.
      for (const j of others.filter((j) => j.state.status === "planned")) this.drop(j)
      // Then those go that a chat has, before any that nobody has read.
      const over = others.filter((j) => j.state.status !== "planned")
      const [read, unread] = [over.filter((j) => j.state.delivered), over.filter((j) => !j.state.delivered)]
      for (const j of [...unread, ...read].slice(KEPT_PER_OWNER - 1)) this.drop(j)
      const j = this.hold({
        id: "research_" + randomBytes(16).toString("hex"),
        owner,
        model: given.model,
        from: Math.max(1, given.first_source),
        question,
        status: "planning",
        createdAt: this.now(),
        startedAt: 0,
        endedAt: 0,
        level: 0,
        doing: "",
        parts: [],
        steps: [],
        sources: [],
        notes: [],
        missing: [],
        unanswered: [],
        report: "",
        error: "",
        interrupted: false,
        delivered: false
      })
      j.left = left
      yield* this.work(j, "planned", (w) => makePlan(j.state, visible(given.context).slice(-MAX_CHAT), w))
      return this.answer(j, 202)
    })
  )

  /** GET and DELETE /_localbase/research/{id}. */
  readonly one: Effect.Effect<Response, never, Request> = this.handled(
    Effect.gen({ self: this }, function* () {
      const j = yield* this.named
      const req = yield* HttpServerRequest.HttpServerRequest
      if (req.method === "DELETE") {
        yield* this.halt(j)
        this.drop(j)
        return ApiError.json(200, { id: j.state.id, object: "localbase.research.deleted", deleted: true }, NO_STORE)
      }
      const after = parseQuery(req.url.split("?")[1] ?? "").values.get("after")?.[0]
      // A page asks again and again: nothing new is nothing to send.
      if (after === String(j.version)) return HttpServerResponse.empty({ status: 204, headers: NO_STORE })
      return this.answer(j)
    })
  )

  /** POST /_localbase/research/{id}/start: with the sub-questions as the person left them. */
  readonly start: Effect.Effect<Response, never, Request> = this.handled(
    Effect.gen({ self: this }, function* () {
      const j = yield* this.named
      const { parts } = yield* readStart
      const s = j.state
      const asked = [...new Set(parts.map((p) => plainLine(p, MAX_PART)).filter(Boolean))]
      if (asked.length === 0 || asked.length > this.limits.parts)
        return yield* ApiError.badRequest(`Give 1 to ${this.limits.parts} questions to look into.`, "parts")
      if (s.status !== "planned")
        return yield* refuse(409, "research_not_planned", "This research isn’t waiting to be started.")
      if (this.closing) return yield* ApiError.serviceUnavailable("Gateway")
      const full = this.full(s.owner)
      if (full !== undefined) return yield* full
      const { left } = yield* this.service
      if (left === 0) return yield* this.noneLeft()
      j.left = left
      s.parts = asked.map((question) => s.parts.find((p) => p.question === question) ?? plainPart(question))
      s.status = "looking"
      s.startedAt = this.now()
      yield* this.work(j, "done", (w) => run(s, w, Deferred.await(j.finish)))
      return this.answer(j, 202)
    })
  )

  /** POST /_localbase/research/{id}/finish: the report from what is there, also after a stop. */
  readonly finish: Effect.Effect<Response, never, Request> = this.handled(
    Effect.gen({ self: this }, function* () {
      const j = yield* this.named
      const s = j.state
      if (s.status === "looking") Deferred.doneUnsafe(j.finish, Exit.void)
      else if (this.view(j).can_write) {
        if (this.closing) return yield* ApiError.serviceUnavailable("Gateway")
        const full = this.full(s.owner)
        if (full !== undefined) return yield* full
        s.status = "writing"
        s.error = ""
        s.interrupted = false
        // The time between isn't time it worked.
        s.startedAt = this.now() - (s.endedAt - s.startedAt)
        s.endedAt = 0
        yield* this.work(j, "done", (w) => run(s, w, Effect.never, false))
      } else if (s.status !== "writing" && s.status !== "done")
        return yield* refuse(409, "research_nothing_found", "Nothing was found yet that could be written up.")
      return this.answer(j, 202)
    })
  )

  /** POST /_localbase/research/{id}/stop. */
  readonly stop: Effect.Effect<Response, never, Request> = this.handled(
    Effect.gen({ self: this }, function* () {
      const j = yield* this.named
      yield* this.halt(j)
      return this.answer(j)
    })
  )

  /** POST /_localbase/research/{id}/delivered: a chat has kept the report, so it isn't offered any more. */
  readonly delivered: Effect.Effect<Response, never, Request> = this.handled(
    Effect.gen({ self: this }, function* () {
      const j = yield* this.named
      if (j.state.status === "done" && !j.state.delivered) {
        j.state.delivered = true
        this.touch(j)
      }
      return this.answer(j)
    })
  )

  activeCount(): number {
    return [...this.jobs.values()].filter(active).length
  }

  /** Stops what is going and writes its files. Safe to call more than once. */
  shutdown(waitMs: number): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      this.closing = true
      clearInterval(this.sweeper)
      yield* Effect.forEach([...this.jobs.values()], (j) => this.halt(j), { concurrency: "unbounded" }).pipe(
        Effect.timeoutOption(waitMs)
      )
      yield* this.files.close
    })
  }
}
