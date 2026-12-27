// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Checks that the gateway running on a root serves real inference, with a temporary key that is deleted
 * afterwards. The key goes to the proven gateway alone: no proxy, and no redirect, so a 3xx is a failure
 * and nothing else sees the key.
 */
import { Data, Effect, Result } from "effect"
import type { Log } from "../audit/audit.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { isDecision } from "../catalog/spec.ts"
import { makeFetch } from "../localhttp/localhttp.ts"
import type { Root } from "../root/root.ts"
import { errorText } from "../shared/errors.ts"
import { isObject } from "../shared/guards.ts"
import { struct } from "../shared/json.ts"
import type { Config, Store } from "../store/store.ts"
import { Version } from "../version/version.ts"
import { dial } from "./instance.ts"

/** The root whose gateway is checked. */
export interface Target {
  readonly root: Root
  readonly store: Store
  readonly audit: Log
}

/** A check the gateway did not pass, in its own words. */
export class SmokeFailure extends Data.TaggedError("SmokeFailure")<{ readonly message: string }> {}

const fail = (message: string) => Effect.fail(new SmokeFailure({ message }))

const parseJSON = (s: string): unknown => {
  try {
    return JSON.parse(s)
  } catch {
    return undefined
  }
}

const field = (v: unknown, name: string): unknown => (isObject(v) ? v[name] : undefined)
const text = (v: unknown): string => (typeof v === "string" ? v : "")
const list = (v: unknown): ReadonlyArray<unknown> => (Array.isArray(v) ? v : [])

/** Why a request was refused: its error message and code, or the start of its body. */
export const errorReason = (status: number, body: string): string => {
  const error = field(parseJSON(body), "error")
  let reason: string
  if (isObject(error)) {
    const code = error["code"]
    reason = text(error["message"]) + (typeof code === "string" ? ` (${code})` : "")
  } else {
    // The cut can split a character, which shows as U+FFFD.
    reason = new TextDecoder().decode(new TextEncoder().encode(body.trim()).subarray(0, 300))
  }
  return reason === "" ? `HTTP ${status}` : `HTTP ${status}: ${reason}`
}

const localFetch = makeFetch(0)

interface Resident {
  readonly model: string
  readonly decisionModels: ReadonlySet<string>
}

/** The gateway at `base`, asked with `key`. */
class Prober {
  constructor(
    readonly base: string,
    private readonly key: string,
    private readonly timeoutMs: number
  ) {}

  /** The JSON a route answers 200 with; undefined when the body isn't JSON. */
  private ask(method: string, path: string, body?: unknown, timeoutMs = this.timeoutMs) {
    const headers: Record<string, string> = {}
    if (this.key !== "") {
      headers["Authorization"] = "Bearer " + this.key
      headers["X-Api-Key"] = this.key
    }
    if (body !== undefined) headers["Content-Type"] = "application/json"
    return Effect.tryPromise({
      try: async () => {
        const res = await localFetch(this.base + path, {
          method,
          headers,
          signal: AbortSignal.timeout(timeoutMs),
          ...(body !== undefined ? { body: JSON.stringify(body) } : {})
        })
        return { status: res.status, body: await res.text().catch(() => "") }
      },
      catch: (e) =>
        new SmokeFailure({
          message:
            e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")
              ? `no response within ${timeoutMs / 1000}s`
              : `request failed: ${errorText(e)}`
        })
    }).pipe(
      Effect.flatMap((answer) =>
        answer.status === 200 ? Effect.succeed(parseJSON(answer.body)) : fail(errorReason(answer.status, answer.body))
      )
    )
  }

  health() {
    return Effect.flatMap(this.ask("GET", "/health", undefined, 5000), (health) => {
      const status = text(field(health, "status"))
      if (status === "") return fail("health response has an unexpected shape")
      if (status !== "ok") return fail(`gateway reports status ${status}`)
      const llm = field(field(health, "modalities"), "llm")
      if (field(llm, "configured") !== true) return fail("the gateway has no LLM configured")
      const state = text(field(llm, "state"))
      if (state === "failed") return fail("the LLM runtime is in the failed state")
      const version = text(field(health, "version")) || "unknown"
      const mismatch = version !== Version ? ` (this CLI is ${Version})` : ""
      return Effect.succeed(`ok, version ${version}${mismatch}, llm ${state}`)
    })
  }

  resident() {
    return this.ask("GET", "/_localbase/models").pipe(
      Effect.mapError((e) => new SmokeFailure({ message: `could not read model residency: ${e.message}` })),
      Effect.flatMap((body) => {
        const data = field(body, "data") ?? []
        if (!isObject(body) || !Array.isArray(data)) return fail("model metadata has an unexpected shape")
        const llms = data.filter((m) => field(field(m, "catalog"), "kind") === "llm")
        const ids = (of: (m: unknown) => boolean) => llms.filter(of).map((m) => text(field(m, "id")))
        const resident: Resident = {
          model: ids((m) => isObject(field(field(m, "device"), "runtime")))[0] ?? "",
          decisionModels: new Set(ids((m) => field(field(field(m, "catalog"), "capabilities"), "kind") === "decision"))
        }
        return Effect.succeed(resident)
      })
    )
  }

  chat(model: string) {
    const request = { max_tokens: 4, messages: [{ content: "Reply with OK.", role: "user" }], model, stream: false }
    return Effect.flatMap(this.ask("POST", "/v1/chat/completions", request), (body) => {
      const choices = list(field(body, "choices"))
      if (choices.length === 0) return fail("chat completion has no choices")
      const message = field(choices[0], "message")
      const answered = ["content", "reasoning", "reasoning_content"].some((k) => text(field(message, k)) !== "")
      const used = field(field(body, "usage"), "completion_tokens")
      const tokens = typeof used === "number" ? Math.trunc(used) : 0
      if (!answered && tokens <= 0) return fail("chat completion returned no output")
      return Effect.succeed(`completed with ${tokens} output token${tokens === 1 ? "" : "s"}`)
    })
  }

  decide(model: string) {
    const request = {
      model,
      questions: { ok: { instructions: "Is this a test?", type: "noul" } },
      state: "LocalBase smoke check."
    }
    return Effect.flatMap(this.ask("POST", "/v1/systemone", request), (body) => {
      const answer = field(field(body, "answers"), "ok")
      const noul = field(answer, "noul")
      if (field(answer, "type") !== "noul" || typeof noul !== "number") {
        return fail("decision response has no answer to the question")
      }
      return Effect.succeed(`answered a yes/no question (noul ${noul.toFixed(2)})`)
    })
  }

  private askAbout(model: string, path: string, request: Record<string, unknown>) {
    return Effect.filterOrFail(
      this.ask("POST", path, { model, ...request }),
      (body) => field(body, "model") === model,
      () => new SmokeFailure({ message: "Unexpected model in response." })
    )
  }

  embed(model: string) {
    return Effect.flatMap(this.askAbout(model, "/v1/embeddings", { input: "Hello" }), (body) => {
      const vector = list(field(list(field(body, "data"))[0], "embedding"))
      return vector.length > 0 && vector.every(Number.isFinite)
        ? Effect.succeed("Received an embedding")
        : fail("No valid embedding returned.")
    })
  }

  respond(model: string) {
    const request = { input: "Reply with OK.", store: false, max_output_tokens: 64 }
    return Effect.flatMap(this.askAbout(model, "/v1/responses", request), (body) => {
      const parts = list(field(body, "output")).flatMap((item) => list(field(item, "content")))
      return parts.some((part) => text(field(part, "text")) !== "")
        ? Effect.succeed("Received a text response")
        : fail("No text output returned.")
    })
  }
}

const provenBase = (root: Root) =>
  Effect.gen(function* () {
    const { client, state, detail } = yield* dial(root)
    if (client !== undefined) return client.base
    const why =
      state === "missing"
        ? "no gateway is running"
        : state === "stale"
          ? "the recorded gateway process is no longer running"
          : detail
    return yield* fail(`${why} for ${root.dir}`)
  })

/** A key for this scope only. One it fails to delete expires in a day. */
const temporaryKey = ({ store, audit }: Target, purpose: string, scopes: ReadonlyArray<string>) =>
  Effect.map(
    Effect.acquireRelease(audit.temporaryKey(store.sql, `local-base ${purpose} (temporary)`, scopes, purpose), (key) =>
      Effect.ignore(key.end)
    ),
    (key) => key.raw
  )

export interface Step {
  readonly name: string
  readonly model: string | null
  readonly ok: boolean
  readonly durationMs: number
  readonly detail: string
}

export interface SmokeOptions {
  /** Another LLM to switch to and back from. */
  readonly switchTo?: string | undefined
  readonly timeoutMs: number
  /** Told each step as it ends. */
  readonly onStep: (step: Step) => void
}

/** Health, one inference on the resident model, and optionally a switch there and back. It stops at the first failure. */
export const smoke = (target: Target & { readonly catalog: Catalog; readonly config: Config }, o: SmokeOptions) =>
  Effect.gen(function* () {
    const steps: Array<Step> = []
    let gatewayUrl: string | null = null

    const step = <A, E>(name: string, model: string, work: Effect.Effect<A, E>, detail: (done: A) => string) =>
      Effect.gen(function* () {
        const start = Date.now()
        const result = yield* Effect.result(work)
        if (Result.isFailure(result) && !(result.failure instanceof SmokeFailure))
          return yield* Effect.fail(result.failure)
        const ended: Step = struct({
          name,
          model: model === "" ? null : model,
          ok: Result.isSuccess(result),
          durationMs: Date.now() - start,
          detail: Result.isSuccess(result) ? detail(result.success) : errorText(result.failure)
        })
        steps.push(ended)
        o.onStep(ended)
        return yield* Effect.fromResult(result)
      })
    const said = (detail: string) => detail

    const run = Effect.gen(function* () {
      const health = Effect.gen(function* () {
        const base = yield* provenBase(target.root)
        gatewayUrl = base
        return { base, health: yield* new Prober(base, "", o.timeoutMs).health() }
      })
      const { base } = yield* step("health", "", health, (h) => `${h.health} at ${h.base}`)
      const key = yield* temporaryKey(target, "smoke", ["inference:chat", "inference:decision", "models:read"])
      const prober = new Prober(base, key, o.timeoutMs)
      const resident = Result.getOrUndefined(yield* Effect.result(prober.resident()))
      const decides = (id: string) => {
        const spec = target.catalog.byId(id)
        return resident?.decisionModels.has(id) === true || (spec !== undefined && isDecision(spec))
      }
      const infer = (id: string) => (decides(id) ? prober.decide(id) : prober.chat(id))
      const switchModel = (from: string, to: string) =>
        Effect.gen(function* () {
          const inferred = yield* Effect.result(infer(to))
          const now = Result.getOrUndefined(yield* Effect.result(prober.resident()))?.model ?? ""
          if (Result.isFailure(inferred)) {
            return yield* now === from
              ? fail(`${inferred.failure.message}; ${from} is still resident`)
              : inferred.failure
          }
          if (now === from) return yield* fail(`switch was rolled back; ${from} is still resident`)
          if (now !== to) return yield* fail(`switch did not land; resident model is ${now === "" ? "none" : now}`)
          return `${to} is resident and answered`
        })

      const model = resident?.model || (target.config.active["llm"] ?? "")
      yield* step(decides(model) ? "decision" : "chat", model, infer(model), said)
      const other = o.switchTo
      if (other === undefined) return
      const there = other === model ? fail(`${other} is already the resident model`) : switchModel(model, other)
      yield* step("switch", other, there, said)
      yield* step("switch-back", model, switchModel(other, model), said)
    })
    yield* Effect.catchTag(Effect.scoped(run), "SmokeFailure", () => Effect.void)
    const failed = steps.find((s) => !s.ok)
    return {
      passed: failed === undefined,
      gatewayUrl,
      steps,
      failure: failed === undefined ? null : `${stepLabel(failed)}: ${failed.detail}`
    }
  })

export const stepLabel = (step: Step): string => (step.model === null ? step.name : `${step.name} ${step.model}`)

/** One request to a model for a task, whichever model is resident. */
export const probeModel = (target: Target, model: string, task: string, api: string | null) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { client } = yield* dial(target.root)
      if (client === undefined) return yield* fail("No verified gateway is running for this root.")
      yield* new Prober(client.base, "", PROBE_TIMEOUT_MS).health()
      const scope = task === "decisions" ? "decision" : task === "embeddings" ? "embeddings" : "chat"
      const prober = new Prober(
        client.base,
        yield* temporaryKey(target, "provision", ["inference:" + scope]),
        PROBE_TIMEOUT_MS
      )
      if (task === "decisions") return yield* prober.decide(model)
      if (task === "embeddings") return yield* prober.embed(model)
      return yield* api === "responses" ? prober.respond(model) : prober.chat(model)
    })
  )

const PROBE_TIMEOUT_MS = 300_000
