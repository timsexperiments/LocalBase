// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `smoke` (cmd/localbase/smoke.go): checks that the running gateway serves real inference (#356,
 * #360): health, then a 4-token chat or one decision question with a temporary key that is deleted
 * afterwards, and optionally a switch to another LLM and back.
 */
import { Data, Effect } from "effect"
import { isDecision } from "../catalog/spec.ts"
import { type Ctx, inputf } from "../cli/cli.ts"
import { errorText, findError } from "../cli/printable.ts"
import { makeFetch } from "../localhttp/localhttp.ts"
import { goStruct } from "../obs/json.ts"
import { healthURL } from "../root/lock.ts"
import { verifiedOwnerState } from "../service/status.ts"
import { Version } from "../version/version.ts"
import type { Cmd } from "./common.ts"
import { type Env, openEnv, storeOf } from "./env.ts"

/** A step that failed, in its own words: the check goes on to its verdict. */
export class SmokeFailure extends Data.TaggedError("SmokeFailure")<{ readonly msg: string }> {
  override get message(): string {
    return this.msg
  }
}

const failf = (msg: string) => Effect.fail(new SmokeFailure({ msg }))

/**
 * Go's %g of a number of seconds: the shortest digits, with an exponent (at least two digits) when it
 * is below -4 or at least 6, as in `1e+06`.
 */
export const goG = (n: number): string => {
  if (Number.isNaN(n)) return "NaN"
  if (!Number.isFinite(n)) return n > 0 ? "+Inf" : "-Inf"
  if (n === 0) return Object.is(n, -0) ? "-0" : "0"
  const [mantissa = "", exp = "0"] = n.toExponential().split("e")
  const e = Number(exp)
  if (e < -4 || e >= 6) return `${mantissa}e${e < 0 ? "-" : "+"}${String(Math.abs(e)).padStart(2, "0")}`
  return String(n)
}

interface Step {
  readonly name: string
  readonly model: string | null
  readonly ok: boolean
  readonly durationMs: number
  readonly detail: string
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** Why a request was refused: its error message and code, or the start of its body. */
export const errorReason = (status: number, body: string): string => {
  let msg = body.trim()
  // Go cuts the body at 300 bytes, which can split a character: that shows as U+FFFD.
  const bytes = new TextEncoder().encode(msg)
  if (bytes.length > 300) msg = new TextDecoder().decode(bytes.subarray(0, 300))
  try {
    const e: unknown = JSON.parse(body)
    if (isObj(e) && isObj(e["error"])) {
      const err = e["error"]
      msg = typeof err["message"] === "string" ? err["message"] : ""
      if (typeof err["code"] === "string") msg += ` (${err["code"]})`
    }
  } catch {
    // not JSON: the body as it is
  }
  return msg === "" ? `HTTP ${status}` : `HTTP ${status}: ${msg}`
}

interface LlmView {
  readonly resident: string
  readonly decision: ReadonlySet<string>
}

const parseJSON = (s: string): unknown => {
  try {
    return JSON.parse(s)
  } catch {
    return undefined
  }
}

class Smoker {
  base = ""
  key = ""
  private readonly fetch = makeFetch(0)
  constructor(readonly timeoutMs: number) {}

  do(method: string, path: string, body: unknown, timeoutMs: number) {
    const self = this
    return Effect.gen(function* () {
      const headers: Record<string, string> = {}
      if (self.key !== "") {
        headers["Authorization"] = "Bearer " + self.key
        headers["X-Api-Key"] = self.key
      }
      if (body !== undefined) headers["Content-Type"] = "application/json"
      const r = yield* Effect.result(
        Effect.tryPromise({
          try: async () => {
            const res = await self.fetch(self.base + path, {
              method,
              headers,
              signal: AbortSignal.timeout(timeoutMs),
              ...(body !== undefined ? { body: JSON.stringify(body) } : {})
            })
            return { status: res.status, text: await res.text().catch(() => "") }
          },
          catch: (e) => e
        })
      )
      if (r._tag === "Failure") {
        const e = r.failure
        if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
          return yield* failf(`no response within ${goG(timeoutMs / 1000)}s`)
        }
        return yield* failf(`request failed: ${errorText(e)}`)
      }
      return r.success
    })
  }

  health() {
    const self = this
    return Effect.gen(function* () {
      const { status, text } = yield* self.do("GET", "/health", undefined, 5000)
      if (status !== 200) return yield* failf(errorReason(status, text))
      const h = parseJSON(text)
      if (!isObj(h) || typeof h["status"] !== "string" || h["status"] === "") {
        return yield* failf("health response has an unexpected shape")
      }
      if (h["status"] !== "ok") return yield* failf(`gateway reports status ${h["status"]}`)
      const mods = h["modalities"]
      const llm = isObj(mods) && isObj(mods["llm"]) ? mods["llm"] : undefined
      if (llm === undefined || llm["configured"] !== true) return yield* failf("the gateway has no LLM configured")
      const state = typeof llm["state"] === "string" ? llm["state"] : ""
      if (state === "failed") return yield* failf("the LLM runtime is in the failed state")
      const v = typeof h["version"] === "string" && h["version"] !== "" ? h["version"] : "unknown"
      const mismatch = v !== Version ? ` (this CLI is ${Version})` : ""
      return `ok, version ${v}${mismatch}, llm ${state}`
    })
  }

  llms() {
    const self = this
    return Effect.gen(function* () {
      const { status, text } = yield* self.do("GET", "/_localbase/models", undefined, self.timeoutMs)
      if (status !== 200) return yield* failf(`could not read model residency: ${errorReason(status, text)}`)
      const list = parseJSON(text)
      if (!isObj(list) || (list["data"] !== undefined && list["data"] !== null && !Array.isArray(list["data"]))) {
        return yield* failf("model metadata has an unexpected shape")
      }
      let resident = ""
      const decision = new Set<string>()
      for (const m of Array.isArray(list["data"]) ? list["data"] : []) {
        if (!isObj(m)) continue
        const cat = isObj(m["catalog"]) ? m["catalog"] : {}
        if (cat["kind"] !== "llm") continue
        const id = typeof m["id"] === "string" ? m["id"] : ""
        const device = isObj(m["device"]) ? m["device"] : {}
        if (isObj(device["runtime"]) && resident === "") resident = id
        const caps = cat["capabilities"]
        if (isObj(caps) && caps["kind"] === "decision") decision.add(id)
      }
      const v: LlmView = { resident, decision }
      return v
    })
  }

  chat(model: string) {
    const self = this
    return Effect.gen(function* () {
      const { status, text } = yield* self.do(
        "POST",
        "/v1/chat/completions",
        { max_tokens: 4, messages: [{ content: "Reply with OK.", role: "user" }], model, stream: false },
        self.timeoutMs
      )
      if (status !== 200) return yield* failf(errorReason(status, text))
      const c = parseJSON(text)
      const choices = isObj(c) && Array.isArray(c["choices"]) ? c["choices"] : []
      if (choices.length === 0) return yield* failf("chat completion has no choices")
      let out = ""
      const first: unknown = choices[0]
      const m = isObj(first) && isObj(first["message"]) ? first["message"] : undefined
      if (m !== undefined) {
        for (const k of ["content", "reasoning", "reasoning_content"]) {
          const p = m[k]
          if (typeof p === "string" && p !== "" && out === "") out = p
        }
      }
      const usage = isObj(c) && isObj(c["usage"]) ? c["usage"] : undefined
      const tokens =
        usage !== undefined && typeof usage["completion_tokens"] === "number"
          ? Math.trunc(usage["completion_tokens"])
          : 0
      if (out === "" && tokens <= 0) return yield* failf("chat completion returned no output")
      return `completed with ${tokens} output token${tokens === 1 ? "" : "s"}`
    })
  }

  decide(model: string) {
    const self = this
    return Effect.gen(function* () {
      const { status, text } = yield* self.do(
        "POST",
        "/v1/systemone",
        {
          model,
          questions: { ok: { instructions: "Is this a test?", type: "noul" } },
          state: "LocalBase smoke check."
        },
        self.timeoutMs
      )
      if (status !== 200) return yield* failf(errorReason(status, text))
      const d = parseJSON(text)
      const answers = isObj(d) && isObj(d["answers"]) ? d["answers"] : {}
      const a = answers["ok"]
      if (!isObj(a) || a["type"] !== "noul" || typeof a["noul"] !== "number") {
        return yield* failf("decision response has no answer to the question")
      }
      return `answered a yes/no question (noul ${a["noul"].toFixed(2)})`
    })
  }

  infer(model: string, isDecisionModel: (id: string) => boolean) {
    return isDecisionModel(model) ? this.decide(model) : this.chat(model)
  }

  switchModel(from: string, to: string, isDecisionModel: (id: string) => boolean) {
    const self = this
    return Effect.gen(function* () {
      const inferred = yield* Effect.result(self.infer(to, isDecisionModel))
      const now = yield* Effect.result(self.llms())
      const resident = now._tag === "Success" ? now.success.resident : ""
      if (inferred._tag === "Failure") {
        const sf = findError(inferred.failure, (x): x is SmokeFailure => x instanceof SmokeFailure)
        if (sf !== undefined && resident === from) return yield* failf(`${sf.msg}; ${from} is still resident`)
        return yield* Effect.fail(inferred.failure)
      }
      if (resident === from) return yield* failf(`switch was rolled back; ${from} is still resident`)
      if (resident !== to)
        return yield* failf(`switch did not land; resident model is ${resident === "" ? "none" : resident}`)
      return `${to} is resident and answered`
    })
  }
}

export const smokeCommand = (): Cmd => ({
  name: "smoke",
  summary: "Check that a running gateway serves real inference",
  examples: ["local-base smoke", "local-base smoke --json --switch-to qwen3.5-4b-q4_k_m"],
  options: [
    { name: "switch-to", value: "<model>", help: "Also switch to this LLM and back; interrupts other clients" },
    { name: "timeout", value: "<seconds>", help: "Per-request timeout, including model loads (default 300)" }
  ],
  exitCodeFor: (data) => (isObj(data) && data["passed"] === false ? 1 : 0),
  run: runSmoke
})

function runSmoke(c: Ctx) {
  return Effect.scoped(
    Effect.gen(function* () {
      let timeout = 300
      const n = yield* c.int("timeout").pipe(Effect.mapError(() => inputf("timeout: must be a positive integer")))
      if (n !== undefined) {
        if (n <= 0) return yield* inputf("timeout: must be a positive integer")
        timeout = n
      }
      const e = yield* openEnv(c.global.root, c.stderr)
      const target = c.string("switch-to")
      if (target !== "") {
        const s = e.catalog.byId(target)
        if (s === undefined || s.kind !== "llm") return yield* inputf(`Unknown LLM model id: ${target}`)
      }
      // The key goes to the proven gateway alone: no proxy, and no redirect, so a 3xx is the step's
      // answer (a failure) and nothing else sees the key (localhttp).
      const s = new Smoker(timeout * 1000)
      const steps: Array<Step> = []
      let gatewayURL: string | null = null
      let failure: string | null = null
      const step = <E>(name: string, model: string, work: Effect.Effect<string, E>) =>
        Effect.gen(function* () {
          const start = Date.now()
          const r = yield* Effect.result(work)
          let detail: string
          if (r._tag === "Failure") {
            const sf = findError(r.failure, (x): x is SmokeFailure => x instanceof SmokeFailure)
            if (sf === undefined) return yield* Effect.fail(r.failure)
            detail = sf.msg
          } else detail = r.success
          const label = model !== "" ? `${name} ${model}` : name
          const dur = Date.now() - start
          const ok = r._tag === "Success"
          steps.push(goStruct({ name, model: model !== "" ? model : null, ok, durationMs: dur, detail }))
          if (ok) {
            c.info`PASS ${label}: ${detail} (${dur} ms)`
            return
          }
          c.error`FAIL ${label}: ${detail}`
          failure = `${label}: ${detail}`
          return yield* Effect.fail(r.failure)
        })
      const run = Effect.gen(function* () {
        yield* step(
          "health",
          "",
          Effect.gen(function* () {
            // smoke sends its key there: proven first
            const v = yield* verifiedOwnerState(e.root)
            if (v.state !== "active" || v.owner === undefined) {
              const detail =
                v.state === "missing"
                  ? "no gateway is running"
                  : v.state === "stale"
                    ? "the recorded gateway process is no longer running"
                    : v.detail
              return yield* failf(`${detail} for ${e.root.dir}`)
            }
            s.base = healthURL(v.owner).replace(/\/health$/, "")
            gatewayURL = s.base
            const h = yield* s.health()
            return `${h} at ${s.base}`
          })
        )
        const tmp = yield* e.audit.temporaryKey(
          storeOf(e).sql,
          "local-base smoke (temporary)",
          ["inference:chat", "inference:decision", "models:read"],
          "smoke"
        )
        // As before, a key it fails to delete is left to expire in a day.
        yield* Effect.addFinalizer(() => Effect.ignore(tmp.end))
        s.key = tmp.raw
        const view = yield* Effect.result(s.llms())
        const v = view._tag === "Success" ? view.success : undefined
        const isDecisionModel = (id: string) => {
          if (v?.decision.has(id) === true) return true
          const spec = e.catalog.byId(id)
          return spec !== undefined && isDecision(spec)
        }
        const model = v !== undefined && v.resident !== "" ? v.resident : (e.config.active["llm"] ?? "")
        const kind = isDecisionModel(model) ? "decision" : "chat"
        yield* step(kind, model, s.infer(model, isDecisionModel))
        if (target === "") return
        yield* step(
          "switch",
          target,
          target === model
            ? failf(`${target} is already the resident model`)
            : s.switchModel(model, target, isDecisionModel)
        )
        yield* step("switch-back", model, s.switchModel(target, model, isDecisionModel))
      })
      const ran = yield* Effect.result(Effect.scoped(run))
      if (
        ran._tag === "Failure" &&
        findError(ran.failure, (x): x is SmokeFailure => x instanceof SmokeFailure) === undefined
      ) {
        return yield* Effect.fail(ran.failure)
      }
      if (failure === null) c.info`Smoke check passed.`
      else c.error`Smoke check failed: ${failure}`
      return { passed: failure === null, gatewayUrl: gatewayURL, steps, failure }
    })
  )
}

/** Probe the requested model by ID even when a different model is resident. */
export const checkSelected = (e: Env, model: string, task: string, api: string | null) =>
  Effect.scoped(
    Effect.gen(function* () {
      const owner = yield* verifiedOwnerState(e.root)
      if (owner.state !== "active" || !owner.owner) return yield* failf("No verified gateway is running for this root.")
      const s = new Smoker(300_000)
      s.base = healthURL(owner.owner).replace(/\/health$/, "")
      yield* s.health()
      const scope = task === "decisions" ? "decision" : task === "embeddings" ? "embeddings" : "chat"
      const key = yield* Effect.acquireRelease(
        e.audit.temporaryKey(storeOf(e).sql, "local-base provision (temporary)", ["inference:" + scope], "provision"),
        (k) => Effect.ignore(k.end)
      )
      s.key = key.raw
      if (task === "decisions") return yield* s.decide(model)
      if (task !== "embeddings" && api !== "responses") return yield* s.chat(model)
      const embeddings = task === "embeddings"
      const { status, text } = yield* s.do(
        "POST",
        embeddings ? "/v1/embeddings" : "/v1/responses",
        embeddings
          ? { model, input: "Hello" }
          : { model, input: "Reply with OK.", store: false, max_output_tokens: 64 },
        s.timeoutMs
      )
      if (status !== 200) return yield* failf(errorReason(status, text))
      const body = parseJSON(text)
      if (!isObj(body) || body.model !== model) return yield* failf("Unexpected model in response.")
      if (embeddings) {
        const vector = Array.isArray(body.data) ? body.data[0]?.embedding : undefined
        if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite))
          return yield* failf("No valid embedding returned.")
        return "Received an embedding"
      }
      if (
        !Array.isArray(body.output) ||
        !body.output.some(
          (m) =>
            isObj(m) &&
            Array.isArray(m.content) &&
            m.content.some((p) => isObj(p) && typeof p.text === "string" && p.text.length)
        )
      )
        return yield* failf("No text output returned.")
      return "Received a text response"
    })
  )
