// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `connect`: how to point an app at this gateway. */
import { Effect, References, Result } from "effect"
import { loadAccess } from "../auth/access.ts"
import { publicKey } from "../auth/keys.ts"
import { type Ctx, inputf, InputError } from "../cli/cli.ts"
import { Lines } from "../cli/printable.ts"
import * as connect from "../connect/Connect.ts"
import * as instance from "../instance/instance.ts"
import { chatCandidates } from "../library/chatCandidates.ts"
import { open as openLibraryAt } from "../library/library.ts"
import { struct } from "../shared/json.ts"
import { quoted, printableASCII } from "../termsafe/termsafe.ts"
import { type Cmd, withEnv } from "./common.ts"
import { type Env, storeOf } from "./env.ts"
import { openLibrary } from "./imports.ts"
import { parseScopes } from "./keys.ts"
import { placementLLM } from "./placement.ts"
import { gatewayDefaultModel } from "./service.ts"
import { gatewayListen } from "./shared.ts"
import { joinHostPort } from "../shared/address.ts"

/**
 * What --create-key grants by default: enough for an editor or an agent, and no more. The same one
 * tap as the page.
 */
export const CONNECT_SCOPES: ReadonlyArray<string> = ["inference:chat", "models:read"]

/** The addresses, read the same way the page reads them. */
export const connectBases = (e: Env, addr: string): Effect.Effect<Array<connect.Base>> =>
  Effect.gen(function* () {
    let origin = ""
    let edge = false
    const a = yield* Effect.result(loadAccess(e.root.dir))
    if (Result.isSuccess(a) && a.success !== undefined) {
      origin = a.success.origin
      edge = a.success.provider.kind === "cloudflare-access"
    }
    const bases = connect.baseURLs(addr, origin, edge)
    // The configured host and port are always an address; this guards a bad row.
    if (bases.length === 0) {
      return [
        { label: "This computer", url: "http://" + joinHostPort("127.0.0.1", e.config.gatewayPort) + "/v1", note: "" }
      ]
    }
    return bases
  })

/** The installed chat models (chatCandidates that are ready): catalog ones, then imports. */
export const connectModels = (e: Env) =>
  Effect.gen(function* () {
    const lib = yield* Effect.result(openLibraryAt(e.root, storeOf(e), e.catalog, []))
    const list = yield* chatCandidates(
      e.config,
      e.catalog,
      e.root.modelsDir("llm"),
      Result.isSuccess(lib) ? lib.success : undefined // the catalog ones are still listed
    )
    return list.filter((c) => c.ready).map((c) => c.id)
  }).pipe(Effect.catchCause(() => Effect.succeed<Array<string>>([])))

/** The running gateway's effective default, else the active model, else the first installed one. */
export const connectDefaultModel = (e: Env, models: ReadonlyArray<string>): Effect.Effect<string> =>
  Effect.gen(function* () {
    const d = yield* gatewayDefaultModel(e)
    if (d !== undefined && models.includes(d.modelId)) return d.modelId
    const a = e.config.active["llm"] ?? ""
    if (models.includes(a)) return a
    return models[0] ?? ""
  })

/**
 * The context the model runs with here, or 0 when it can't be worked out, and whether it is a plan
 * made here rather than the running gateway's. With a gateway running it is the gateway's figure,
 * which counts its --ctx-size and placements. Without one it is as planned without a running
 * gateway: a plan made now through the library, the same plan the page uses, imported models
 * included, which a gateway started with other flags could change.
 */
export const connectContext = (e: Env, model: string) =>
  Effect.gen(function* () {
    if (model === "") return { tokens: 0, planned: false }
    const { client } = yield* instance.dial(e.root)
    if (client !== undefined) {
      const a = yield* Effect.result(client.get("/_localbase/model-context", { model: [model] }, { timeoutMs: 2000 }))
      if (Result.isSuccess(a) && a.success.status === 200) {
        try {
          const v: unknown = a.success.decode()
          if (typeof v === "object" && v !== null && "contextLength" in v) {
            const n = v.contextLength
            if (typeof n === "number" && Number.isInteger(n) && n > 0) return { tokens: n, planned: false }
          }
        } catch {
          // not JSON: planned below
        }
      }
    }
    const tokens = yield* plannedContext(e, model)
    return { tokens, planned: tokens > 0 }
  }).pipe(Effect.catchCause(() => Effect.succeed({ tokens: 0, planned: false })))

/** connectContext's plan without a gateway, through the library. */
const plannedContext = (e: Env, model: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const lib = yield* openLibrary(e)
      const { llm } = yield* placementLLM(e, lib)
      const plan = yield* llm.plan(model).pipe(Effect.provideService(References.MinimumLogLevel, "None"))
      return plan.budget.effective_context
    })
  ).pipe(Effect.catchCause(() => Effect.succeed(0)))

/** The client and preset asked for, refused when they don't go together. */
const clientAndPreset = (c: Ctx) =>
  Effect.gen(function* () {
    const client = c.args[0] ?? ""
    if (client !== "" && !connect.ids().includes(client)) {
      return yield* inputf(`Unknown client ${quoted(client)}. Expected one of: ${connect.ids().join(", ")}`)
    }
    let preset: connect.Preset = "default"
    if (c.has("preset")) {
      const asked = c.string("preset")
      const known = connect.PRESETS.find((p) => p === asked)
      if (known === undefined) {
        return yield* inputf(`preset: ${quoted(asked)} is not a preset. Expected one of: ${connect.PRESETS.join(", ")}`)
      }
      preset = known
    }
    if (preset !== "default") {
      // Only where the client's own configuration can carry it, so a snippet never claims more.
      const able = connect.idsWith(preset)
      if (client === "") return yield* inputf(`--preset ${preset} needs a client: ${able.join(", ")}`)
      if (!able.includes(client)) {
        return yield* inputf(`--preset ${preset} does not apply to ${client}. Expected one of: ${able.join(", ")}`)
      }
    }
    if (!c.has("create-key")) {
      for (const name of ["name", "scopes", "expires-days"]) {
        if (c.has(name)) return yield* inputf(`--${name} only applies with --create-key`)
      }
    }
    return { client, preset }
  })

const baseURLOption = (c: Ctx, fallback: string) =>
  Effect.gen(function* () {
    if (!c.has("base-url")) return fallback
    const u = connect.normalizeBaseURL(c.string("base-url"))
    if (typeof u !== "string") return yield* inputf(`base-url: ${u.message}`)
    return u
  })

const modelOption = (c: Ctx, models: ReadonlyArray<string>, fallback: string) =>
  Effect.gen(function* () {
    if (!c.has("model")) return fallback
    const model = c.string("model")
    if (models.includes(model)) return model
    if (models.length === 0) {
      return yield* inputf("model: no chat model is installed yet. Run: local-base models install <id>")
    }
    return yield* inputf(
      `model: ${quoted(model)} is not an installed chat model. Expected one of: ${models.join(", ")}`
    )
  })

/** A smaller context than the model's, never a larger one, which the gateway would refuse. */
const contextOption = (c: Ctx, available: number) =>
  Effect.gen(function* () {
    if (!c.has("context")) return available
    const n = yield* c.int("context").pipe(Effect.mapError(() => inputf("context: must be a whole number of tokens")))
    if (available <= 0) {
      return yield* inputf(
        "context: the model's context here is not known, so a smaller one cannot be checked. Start the gateway, or leave --context out"
      )
    }
    if (n === undefined || n < connect.MIN_CONTEXT || n > available) {
      return yield* inputf(
        `context: must be from ${connect.MIN_CONTEXT} to ${available} tokens, the model's context here`
      )
    }
    return n
  })

/** The key --create-key asks for, made and audited. */
const createClientKey = (c: Ctx, e: Env, client: string) =>
  Effect.gen(function* () {
    let name = c.string("name")
    if (!c.has("name")) name = client === "" ? "connect" : "connect-" + client
    let scopes: ReadonlyArray<string> = CONNECT_SCOPES
    if (c.has("scopes")) {
      const parsed = parseScopes(c.string("scopes"))
      if (parsed instanceof InputError) return yield* parsed
      scopes = parsed
    }
    const days = yield* c
      .int("expires-days")
      .pipe(Effect.mapError(() => inputf("expiresDays: must be a positive integer")))
    if (days !== undefined && days <= 0) return yield* inputf("expiresDays: must be a positive integer")
    const made = yield* storeOf(e).createAPIKeyExpiring(name, scopes, days ?? 0)
    yield* e.audit.keyChange("create", made.key)
    return made
  })

const runConnect = (c: Ctx, e: Env) =>
  Effect.gen(function* () {
    const { client, preset } = yield* clientAndPreset(c)
    const { addr, running } = yield* gatewayListen(e)
    const bases = yield* connectBases(e, addr)
    const baseURL = yield* baseURLOption(c, bases[0]?.url ?? "")
    const models = yield* connectModels(e)
    const model = yield* modelOption(c, models, yield* connectDefaultModel(e, models))
    const { tokens: contextTokens, planned } = yield* connectContext(e, model)
    const context = yield* contextOption(c, contextTokens)
    const asked = c.has("context")
    const target = { baseURL, model, context, key: "", preset }
    let key: unknown
    if (c.has("create-key")) {
      const made = yield* createClientKey(c, e, client)
      target.key = made.raw
      key = publicKey(made.key)
      // The secret goes out once: in the snippets, or in the envelope.
      c.error`Created key ${made.key.id} (${made.key.name}). The secret below is not shown again.`
    }
    let list = connect.clients(target)
    if (client !== "") {
      const one = connect.find(client, target)
      list = one === undefined ? [] : [one]
    }
    const data: Record<string, unknown> = {
      baseUrls: bases.map((b) => struct(connect.baseJSON(b))),
      baseUrl: baseURL,
      model,
      models: models.length === 0 ? null : models,
      gateway: { running },
      clients: list.map((cl) => structClient(cl)),
      unusable: connect.UNUSABLE.map((l) => struct({ name: l.name, why: l.why, docs: l.docs }))
    }
    if (contextTokens > 0) {
      data["context"] = asked
        ? { tokens: context, source: "option", model: contextTokens }
        : { tokens: contextTokens, source: planned ? "planned" : "gateway" }
    }
    if (preset !== "default") data["preset"] = preset
    if (key !== undefined) {
      data["key"] = key
      data["secret"] = target.key
    }
    if (c.global.json) return data
    const first = list[0]
    if (client !== "" && first !== undefined) {
      printClient(c, first, target.key !== "")
      if (asked && first.usesContext) {
        c.error`\nContext in these snippets: ${context} tokens, as asked. The model's here: ${contextTokens}.`
      } else if (contextTokens > 0 && planned && first.usesContext) {
        c.error`\nContext in these snippets: ${contextTokens} tokens, as planned without a running gateway.`
      }
      return data
    }
    printOverview(c, bases, baseURL, model, running, target.key, contextTokens, planned, asked ? context : 0)
    return data
  })

const structClient = (cl: connect.Client) => {
  const j = connect.clientJSON(cl)
  return struct({
    ...j,
    snippets: j.snippets.map((s) =>
      struct({
        ...s,
        ...("fields" in s && s.fields !== undefined ? { fields: s.fields.map((f) => struct(f)) } : {})
      })
    )
  })
}

/** The snippet that does the job goes on stdout, so it can go into a file, and everything around it on stderr. */
const printClient = (c: Ctx, client: connect.Client, hasKey: boolean) => {
  const trimmed = (s: string) => new Lines(s.replace(/\n+$/, ""))
  for (const s of client.snippets) {
    if (s.main) continue
    c.error`# ${s.label}\n${trimmed(s.text)}\n`
  }
  for (const s of client.snippets) {
    if (!s.main) continue
    const where = s.path !== "" ? s.label + " in " + s.path : s.label
    c.error`# ${where}`
    c.out`${trimmed(s.text)}`
  }
  if (client.note !== "") c.error`\n${client.note}`
  if (client.presetNote !== "") c.error`\n${client.presetNote}`
  if (!client.run) c.error`\n${connect.NOT_RUN_LABEL}.`
  if (!hasKey && client.snippets.some((s) => s.text.includes(connect.KEY_TOKEN))) {
    c.error`\nGet a key: local-base connect ${client.id} --create-key`
  }
  c.error`\nIts documentation: ${printableASCII(client.docs)}`
}

const printOverview = (
  c: Ctx,
  bases: ReadonlyArray<connect.Base>,
  baseURL: string,
  model: string,
  running: boolean,
  key: string,
  contextTokens: number,
  planned: boolean,
  askedContext: number
) => {
  if (running) c.info`LocalBase is running.`
  else c.info`LocalBase is not running. Start it with: local-base start`
  c.info``
  if (baseURL !== bases[0]?.url) c.info`Address: ${printableASCII(baseURL)}`
  for (const b of bases) {
    c.info`${b.label}: ${printableASCII(b.url)}`
    if (b.note !== "") c.info`  ${b.note}`
  }
  if (model !== "") {
    c.info`Model: ${model}`
    if (askedContext > 0)
      c.info`Context in snippets: ${askedContext} tokens, as asked. The model's here: ${contextTokens}`
    else if (contextTokens > 0 && planned)
      c.info`Context: ${contextTokens} tokens, as planned without a running gateway`
    else if (contextTokens > 0) c.info`Context: ${contextTokens} tokens`
  } else {
    c.info`Model: none installed yet. Run: local-base models catalog`
  }
  if (key !== "") {
    c.info`Key: ${key}`
    c.info`  Store this secret now. It is not shown again.`
  } else {
    c.info`Key: local-base connect --create-key, or local-base keys create --name my-app --scopes ${CONNECT_SCOPES.join(",")}`
  }
  c.info``
  c.info`Snippets for your app: local-base connect <client>`
  c.info`  ${connect.ids().join(", ")}`
  c.info``
  c.info`Use Chat Completions or stateless Responses for text and function calls. Unsupported or unverified clients:`
  for (const l of connect.UNUSABLE) c.info`  ${l.name}: ${l.why}`
}

export const connectCommand = (): Cmd => ({
  name: "connect",
  summary: "Show how to point an app at this gateway",
  usage: "[client]",
  maxArgs: 1,
  options: [
    { name: "model", value: "<id>", help: "Model the snippets use; defaults to the default chat model" },
    { name: "base-url", value: "<url>", help: "Address the snippets use, for a proxy LocalBase cannot know about" },
    {
      name: "preset",
      value: "<default|low-latency>",
      help: "low-latency asks the chat template not to think first (opencode, codex); default is unchanged"
    },
    {
      name: "context",
      value: "<tokens>",
      help: "A smaller context for the snippets, from 2048 up to the model's context here"
    },
    { name: "list", bool: true, help: "List the clients and exit" },
    { name: "create-key", bool: true, help: "Create a key for this app, and fill it in" },
    { name: "name", value: "<label>", help: "The new key's label; defaults to connect-<client>" },
    {
      name: "scopes",
      value: "<permission,...>",
      help: "The new key's complete permissions; defaults to chat and listing models"
    },
    { name: "expires-days", value: "<days>", help: "The new key's expiry" }
  ],
  examples: [
    "local-base connect",
    "local-base connect python --create-key",
    "local-base connect opencode > opencode.json",
    "local-base connect opencode --preset low-latency --context 16384"
  ],
  run: withEnv(runConnect)
})
