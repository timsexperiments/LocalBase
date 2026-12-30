// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Merging what `configure` was given into the configuration.
 */
import { Result } from "effect"
import type { Catalog } from "../catalog/catalog.ts"
import { isDecision, isEmbedding } from "../catalog/spec.ts"
import { trimWhitespace, parseHeaders, validateEndpoint } from "../obs/otlpconfig.ts"
import { usable } from "../secrets/envelope.ts"
import { MIN_CONTEXT_PER_SLOT, slotsWithin } from "../runtime/plan.ts"
import { cloneConfig, type Config, KINDS } from "../store/config.ts"
import { DocumentError, issueString, kindField, summary, validateModels } from "./conf.ts"
import { emptyOverrides, type Overrides } from "./overrides.ts"

/**
 * What configure was given on the command line, apart from the --config file: each option as the
 * person typed it (undefined when not given; a model list split, and present when given), and what the
 * merge needs to know of the root and the machine. Because it is the command line's, mergeInput's
 * refusals and warnings name its flags (--hf-token, --otel-headers).
 */
export interface Input {
  /** --<kind>-models */
  readonly models?: Readonly<Record<string, ReadonlyArray<string>>> | undefined
  /** --active-<kind> */
  readonly active?: Readonly<Record<string, string | undefined>> | undefined
  /** --default-llm-models */
  readonly defaultLlms?: ReadonlyArray<string> | undefined
  /** --host and --port */
  readonly gatewayHost?: string | undefined
  readonly gatewayPort?: string | undefined
  readonly llmHost?: string | undefined
  readonly sttHost?: string | undefined
  readonly ctxMode?: string | undefined
  readonly otelEndpoint?: string | undefined
  readonly otelHeaders?: string | undefined
  readonly parallel?: string | undefined
  readonly hfToken?: string | undefined
  /** Integer options, parsed by the merge. */
  readonly llmPort?: string | undefined
  readonly sttPort?: string | undefined
  readonly ctxSize?: string | undefined
  readonly otelSampleRatio?: string | undefined
  /** The root had a database before this command. */
  readonly existingRoot?: boolean | undefined
  /** HF_TOKEN, which a new root takes when nothing else gives a token. */
  readonly hfTokenEnv?: string | undefined
  /** This machine's memory, for the parallel warning. */
  readonly memoryGB?: number | undefined
}

/** What mergeInput tells the person, in order, and the refusal that stopped it, if any. */
export interface MergeResult {
  readonly warnings: ReadonlyArray<string>
  readonly error?: DocumentError | undefined
}

/** An optional sign and decimal digits within int64. */
const atoi = (s: string): number | undefined => {
  if (!/^[+-]?\d+$/.test(s)) return undefined
  const n = BigInt(s)
  return n < -(2n ** 63n) || n > 2n ** 63n - 1n ? undefined : Number(n)
}

/** An integer option as given (undefined when not), checked against its range. */
const intInput = (
  name: string,
  given: string | undefined,
  lo: number,
  hi: number
): Result.Result<number | undefined, DocumentError> => {
  if (given === undefined) return Result.succeed(undefined)
  const n = atoi(trimWhitespace(given))
  if (n === undefined) return Result.fail(new DocumentError({ message: `--${name} must be an integer` }))
  if (n < lo || n > hi) return Result.fail(new DocumentError({ message: `${name}: must be from ${lo} to ${hi}` }))
  return Result.succeed(n)
}

/**
 * What a secret on the command line costs. Clearing one with an empty value costs nothing, and the
 * value itself is never repeated.
 */
const secretOptionWarnings = (input: Input): Array<string> =>
  [
    { name: "otel-headers", given: input.otelHeaders, instead: "Set OTEL_EXPORTER_OTLP_HEADERS, or use --config" },
    { name: "hf-token", given: input.hfToken, instead: "Set HF_TOKEN, or save it in Settings" }
  ]
    .filter((o) => o.given !== undefined && o.given !== "")
    .map(
      (o) =>
        `Warning: --${o.name} can be read by other users of this computer while the command runs, and stays in your shell history. ${o.instead}.`
    )

/**
 * Merges what configure was given (input) and the --config file (overrides, undefined for none) into
 * cfg: an option given wins over the file, and the file over what is saved. It checks each option as
 * it goes and stops at the first that isn't valid, with a DocumentError (bad input). The warnings are
 * what to tell the person, in order, including on a refusal.
 */
export const mergeInput = (
  cfg: Config,
  input: Input,
  overridesOrNone: Overrides | undefined,
  cat: Catalog
): MergeResult => {
  const overrides = overridesOrNone ?? emptyOverrides()
  const warnings: Array<string> = []
  const refuse = (message: string): MergeResult => ({ warnings, error: new DocumentError({ message }) })

  const lists: Record<string, Array<string>> = {}
  for (const k of KINDS) {
    const ids = input.models?.[k]
    if (ids === undefined) continue
    if (k === "llm" && ids.length === 0) return refuse("llmModels: Too small: expected array to have >=1 items")
    const probe = cloneConfig(cfg)
    probe.selected = { [k]: [...ids] }
    probe.active = {}
    for (const is of validateModels(probe, cat, k !== "video")) {
      if (is.path.startsWith(`selected${kindField(k)}Models`)) return refuse(issueString(is))
    }
    lists[k] = [...ids]
  }
  for (const k of KINDS) {
    const list = lists[k]
    const fromFile = overrides.selected[k]
    if (list !== undefined) cfg.selected[k] = list
    else if (fromFile !== undefined) cfg.selected[k] = [...fromFile]
    const given = input.active?.[k]
    const fileActive = overrides.active[k]
    const selected = cfg.selected[k] ?? []
    if (given !== undefined) {
      if (given === "") return refuse(`active${kindField(k)}: Too small: expected string to have >=1 characters`)
      cfg.active[k] = given
    } else if (fileActive !== undefined) {
      cfg.active[k] = fileActive
    } else if (!selected.includes(cfg.active[k] ?? "")) {
      cfg.active[k] = selected[0] ?? ""
    }
  }
  if (input.defaultLlms !== undefined) {
    const ids = input.defaultLlms
    const seen = new Set<string>()
    for (const id of ids) {
      const s = cat.byId(id)
      if (!(cfg.selected["llm"] ?? []).includes(id)) {
        return refuse(`defaultLlmModels: ${id} must also be present in selectedLlmModels`)
      }
      if (s !== undefined && (isDecision(s) || isEmbedding(s))) {
        return refuse(`defaultLlmModels: ${id} must name a chat model`)
      }
      if (seen.has(id)) return refuse("defaultLlmModels: must not contain duplicates")
      seen.add(id)
    }
    cfg.defaultLlms = undefined
    if (ids.length === 1 && input.active?.["llm"] !== undefined && ids[0] !== cfg.active["llm"]) {
      return refuse("defaultLlmModels: a single default must equal activeLlmModel")
    } else if (ids.length === 1) {
      cfg.active["llm"] = ids[0] ?? ""
    } else if (ids.length >= 2) {
      // activeLlmModel stays as it is: it is launched at start after a rollback, without the fit fallback.
      cfg.defaultLlms = [...ids]
    }
  }
  cfg.gatewayHost = input.gatewayHost ?? overrides.gatewayHost ?? cfg.gatewayHost
  cfg.llmHost = input.llmHost ?? overrides.llmHost ?? cfg.llmHost
  cfg.sttHost = input.sttHost ?? overrides.sttHost ?? cfg.sttHost
  cfg.ctxMode = input.ctxMode ?? overrides.ctxMode ?? cfg.ctxMode
  cfg.otelEndpoint = input.otelEndpoint ?? overrides.otelEndpoint ?? cfg.otelEndpoint
  cfg.otelHeaders = input.otelHeaders ?? overrides.otelHeaders ?? cfg.otelHeaders
  const ints: ReadonlyArray<{
    readonly flag: string
    readonly given: string | undefined
    readonly toml: number | undefined
    readonly set: (n: number) => void
    readonly lo: number
    readonly hi: number
  }> = [
    {
      flag: "port",
      given: input.gatewayPort,
      toml: overrides.gatewayPort,
      set: (n) => (cfg.gatewayPort = n),
      lo: 1,
      hi: 65535
    },
    {
      flag: "llm-port",
      given: input.llmPort,
      toml: overrides.llmPort,
      set: (n) => (cfg.llmPort = n),
      lo: 1,
      hi: 65535
    },
    {
      flag: "stt-port",
      given: input.sttPort,
      toml: overrides.sttPort,
      set: (n) => (cfg.sttPort = n),
      lo: 1,
      hi: 65535
    },
    {
      flag: "ctx-size",
      given: input.ctxSize,
      toml: overrides.ctxSize,
      set: (n) => (cfg.ctxSize = n),
      lo: 1,
      hi: 2_147_483_647
    },
    {
      flag: "otel-sample-ratio",
      given: input.otelSampleRatio,
      toml: overrides.otelSampleRatio,
      set: (n) => (cfg.otelSampleRatio = n),
      lo: 0,
      hi: 100
    }
  ]
  for (const f of ints) {
    const v = intInput(f.flag, f.given, f.lo, f.hi)
    if (Result.isFailure(v)) return { warnings, error: v.failure }
    if (v.success !== undefined) f.set(v.success)
    else if (f.toml !== undefined) f.set(f.toml)
  }
  if (input.ctxMode !== undefined && cfg.ctxMode !== "auto" && cfg.ctxMode !== "explicit") {
    return refuse(`ctxMode: Invalid option: expected one of "auto"|"explicit"`)
  }
  if (input.otelEndpoint !== undefined && cfg.otelEndpoint !== "") {
    const msg = validateEndpoint(cfg.otelEndpoint)
    if (msg !== "") return refuse(`otelEndpoint: ${msg}`)
  }
  if (input.otelHeaders !== undefined) {
    const h = parseHeaders(cfg.otelHeaders)
    if (Result.isFailure(h)) return refuse(`otelHeaders: ${h.failure.message}`)
  }
  warnings.push(...secretOptionWarnings(input))
  const parallel = input.parallel ?? overrides.parallel ?? ""
  if (parallel !== "") {
    const p = trimWhitespace(parallel).toLowerCase()
    if (p !== "auto" && !["1", "2", "3", "4"].includes(p)) {
      return refuse(`Invalid parallel value: ${parallel}. Use 'auto' or an integer from 1 to 4.`)
    }
    cfg.parallel = p
  }
  if (overrides.systemReserve !== undefined) cfg.systemReserve = { ...overrides.systemReserve }
  if (overrides.acceleratorReserve !== undefined) cfg.acceleratorReserve = { ...overrides.acceleratorReserve }
  // --hf-token always replaces ("" clears); a TOML token only fills a missing one.
  if (input.hfToken !== undefined) {
    cfg.hfToken = input.hfToken
  } else if (overrides.hfToken !== undefined) {
    if (usable(cfg.hfToken) === "" || cfg.hfToken === overrides.hfToken) {
      cfg.hfToken = overrides.hfToken
    } else {
      warnings.push(
        "Warning: the hfToken in the TOML file was not applied because a different Hugging Face token is already saved, for example from the admin UI. Replace it there, or pass --hf-token."
      )
    }
  } else if (cfg.hfToken === "" && input.existingRoot !== true) {
    cfg.hfToken = input.hfTokenEnv ?? ""
  }
  const issues = validateModels(cfg, cat, false)
  if (issues.length > 0) return refuse(summary(issues))
  const p = atoi(cfg.parallel)
  const memoryGB = input.memoryGB ?? 0
  if (p !== undefined && p > 1 && memoryGB < 16) {
    warnings.push(
      `Warning: Setting parallel slots to ${p} on a system with only ${memoryGB} GiB VRAM may cause Out-Of-Memory (OOM) crashes.`
    )
  }
  if (p !== undefined && slotsWithin(cfg.ctxSize) < p) {
    warnings.push(
      `Warning: At most ${slotsWithin(cfg.ctxSize)} of ${p} parallel requests will run at once. Each needs at least ${MIN_CONTEXT_PER_SLOT} tokens of context, and the context size is ${cfg.ctxSize}.`
    )
  }
  return { warnings }
}

/** The ids among ids that the catalog has no kind model for, in order. */
export const notInCatalog = (cat: Catalog, kind: string, ids: ReadonlyArray<string>): Array<string> =>
  ids.filter((id) => cat.byId(id)?.kind !== kind)

/** Whether setting an on/off setting now at was to value changes it. Unset counts as off. */
export const toggleChanged = (was: string, value: string): boolean => (was === "on") !== (value === "on")
