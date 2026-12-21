// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Configuration rules that need the catalog (internal/conf/conf.go): defaults, model-selection
 * validation, and the public JSON shape of the config.
 */
import { Data, Effect, Result } from "effect"
import { isAbsolute, join } from "node:path"
import type { Catalog } from "../catalog/catalog.ts"
import { loadRoot } from "../catalog/feed.ts"
import { adoptFormerEntries, missingFormerIds } from "../catalog/former.ts"
import { isDecision, isEmbedding, type Spec, videoRefusal, windowsVideoPreview } from "../catalog/spec.ts"
import { goStruct } from "../obs/json.ts"
import type { OtelConfig } from "../obs/otelresolve.ts"
import { parseHeaders, sanitizedEndpoint, validateEndpoint } from "../obs/otlpconfig.ts"
import { fitFor } from "../runtime/fit.ts"
import { type Config, KINDS } from "../store/config.ts"

export const DEFAULT_GATEWAY_PORT = 2273
export const DEFAULT_LLM_PORT = 18000
export const DEFAULT_STT_PORT = 18080
export const DEFAULT_CTX_SIZE = 131072
/** The compact chat model on every machine (#368). */
const DEFAULT_LLM = "qwen3.5-4b-q4_k_m"
const DEFAULT_IMAGE = "dreamshaper-8-lcm"

export const EXPERIMENTAL_OPT_IN = "Experimental models require models.allowExperimental = true."

/** An invalid document or option; the CLI reports it as bad input. */
export class DocumentError extends Data.TaggedError("DocumentError")<{ readonly message: string }> {}

/**
 * A model that can answer chat: decision and embedding models can be selected but never become the
 * default on their own.
 */
export const canBeDefaultLlm = (s: Spec): boolean => s.kind === "llm" && !isDecision(s) && !isEmbedding(s)

/**
 * Selects a newly installed chat model and makes it the default when the current default cannot run:
 * none is set, or a catalog model with files missing. A working default is left alone, as is an
 * imported one, which the catalog does not know. Reports whether it changed c.
 */
export const activateFirstInstall = (c: Config, s: Spec, cat: Catalog, installed: (s: Spec) => boolean): boolean => {
  if (!canBeDefaultLlm(s) || !installed(s) || c.active["llm"] === s.modelId) return false
  const id = c.active["llm"] ?? ""
  if (id !== "") {
    const cur = cat.byId(id)
    if (cur === undefined || installed(cur)) return false
  }
  const selected = c.selected["llm"] ?? []
  if (!selected.includes(s.modelId)) c.selected["llm"] = [...selected, s.modelId]
  c.active["llm"] = s.modelId
  return true
}

/**
 * A fresh configuration for root (TS defaultConfig). The STT default is the third smallest STT model
 * that fits memoryGB.
 */
export const defaultConfig = (root: string, memoryGB: number, cat: Catalog): Config => {
  let stt = "whisper-base-q8_0"
  const fitting = cat
    .all()
    .filter((s) => s.kind === "stt" && fitFor(s, 0, undefined, [], cat.plannableFeedPeaks(s)).minVramGb <= memoryGB)
  // Array.prototype.sort is stable, as sort.SliceStable is.
  fitting.sort((a, b) => a.storageGb - b.storageGb)
  const pick = fitting.length > 2 ? fitting[2] : fitting[0]
  if (pick !== undefined) stt = pick.modelId
  return {
    root,
    gatewayHost: "127.0.0.1",
    gatewayPort: DEFAULT_GATEWAY_PORT,
    host: "127.0.0.1",
    port: DEFAULT_LLM_PORT,
    ctxSize: DEFAULT_CTX_SIZE,
    ctxMode: "auto",
    sttHost: "127.0.0.1",
    sttPort: DEFAULT_STT_PORT,
    selected: { llm: [DEFAULT_LLM], stt: [stt], tts: [], image: [DEFAULT_IMAGE], video: [] },
    active: { llm: DEFAULT_LLM, stt, tts: "", image: DEFAULT_IMAGE, video: "" },
    allowExperimental: false,
    hfToken: "",
    installMissingModels: false,
    parallel: "auto",
    otelEndpoint: "",
    otelHeaders: "",
    otelSampleRatio: 100,
    systemReserve: { percent: 15, minimumGb: 8 },
    acceleratorReserve: { percent: 10, minimumGb: 2 }
  }
}

const EXPECTED_MODALITIES: Readonly<Record<string, readonly [string, string]>> = {
  llm: ["text", "text"],
  stt: ["audio", "text"],
  tts: ["text", "audio"],
  image: ["text", "image"],
  video: ["text", "video"]
}

/** Whether s is a catalog model of kind with that kind's input and output modalities. */
export const compatible = (s: Spec | undefined, kind: string): s is Spec => {
  const exp = EXPECTED_MODALITIES[kind]
  return (
    s !== undefined &&
    exp !== undefined &&
    s.kind === kind &&
    s.inputModalities.includes(exp[0]) &&
    s.outputModalities.includes(exp[1])
  )
}

/**
 * The host's video runtime target, or "" when the host has none (TS videoTargetFromTopology). Linux
 * NVIDIA targets are deferred (§11).
 */
export const videoTarget = (): string =>
  process.platform === "darwin" && process.arch === "arm64" ? "darwin/arm64/apple-unified" : ""

/** Why a model cannot be selected on this host, or "". */
export const ineligible = (s: Spec, allowExperimental: boolean): string => {
  if (s.qualificationState === "experimental" && !allowExperimental) return EXPERIMENTAL_OPT_IN
  if (s.videoRuntime === undefined) return ""
  if (windowsVideoPreview(s)) return allowExperimental ? "" : EXPERIMENTAL_OPT_IN
  const target = videoTarget()
  for (const t of s.videoRuntime.supportedTargets) {
    if (`${t.platform}/${t.architecture}/${t.accelerator}` === target) return ""
  }
  return videoRefusal(s)
}

const FIELD_NAMES: Readonly<Record<string, string>> = {
  llm: "Llm",
  stt: "Stt",
  tts: "Tts",
  image: "Image",
  video: "Video"
}

/** A kind as it appears inside a configuration field's name: "llm" is the Llm of selectedLlmModels. */
export const kindField = (kind: string): string => FIELD_NAMES[kind] ?? ""

/** One validation failure, formatted like TS issue summaries. */
export interface Issue {
  readonly path: string
  readonly message: string
}

export const issueString = (i: Issue): string => `${i.path}: ${i.message}`

/** Formats issues as TS issueSummary does. */
export const summary = (issues: ReadonlyArray<Issue>): string => issues.map(issueString).join("; ")

/**
 * Checks selections and active models against the catalog. eligibility also applies the
 * experimental and platform rules (saving); loading skips them, as TS does.
 */
export const validateModels = (c: Config, cat: Catalog, eligibility: boolean): Array<Issue> => {
  const issues: Array<Issue> = []
  const check = (field: string, id: string, kind: string) => {
    const s = cat.byId(id)
    if (!compatible(s, kind)) {
      issues.push({ path: field, message: `must name a catalog ${kind} model with compatible modalities` })
    } else if (s.videoCatalogOnly) {
      issues.push({
        path: field,
        message: "catalog-only models cannot be selected or active because LocalBase inference is unavailable"
      })
    } else if (eligibility && ineligible(s, c.allowExperimental) !== "") {
      issues.push(
        { path: field, message: "model is experimental or unsupported on this platform" },
        { path: field, message: ineligible(s, c.allowExperimental) }
      )
    }
  }
  for (const kind of KINDS) {
    const field = `selected${kindField(kind)}Models`
    const ids = c.selected[kind] ?? []
    if (kind === "llm" && ids.length === 0) {
      issues.push({ path: field, message: "Too small: expected array to have >=1 items" })
    }
    const seen = new Set<string>()
    ids.forEach((id, i) => {
      if (seen.has(id)) issues.push({ path: field, message: "must not contain duplicates" })
      seen.add(id)
      check(`${field}.${i}`, id, kind)
    })
    const activeField = `active${kindField(kind)}Model`
    const a = c.active[kind] ?? ""
    if (a !== "") {
      check(activeField, a, kind)
      if (!ids.includes(a))
        issues.push({ path: activeField, message: "must also be present in its selected model list" })
    } else if (kind === "llm") {
      issues.push({ path: activeField, message: "Too small: expected string to have >=1 characters" })
    }
  }
  return issues
}

/** Checks the non-model fields. */
export const validateRow = (c: Config): Array<Issue> => {
  const issues: Array<Issue> = []
  const host = (field: string, h: string) => {
    if (h === "" || Buffer.byteLength(h) > 253 || /[ \t\r\n]/.test(h)) {
      issues.push({ path: field, message: "must be a host name without whitespace" })
    }
  }
  const port = (field: string, p: number) => {
    if (p < 1 || p > 65535) issues.push({ path: field, message: "must be a port from 1 to 65535" })
  }
  if (!isAbsolute(c.root)) issues.push({ path: "root", message: "must be an absolute path" })
  host("gatewayHost", c.gatewayHost)
  port("gatewayPort", c.gatewayPort)
  host("host", c.host)
  port("port", c.port)
  host("sttHost", c.sttHost)
  port("sttPort", c.sttPort)
  if (c.ctxSize < 2048 || c.ctxSize > 2_147_483_647) issues.push({ path: "ctxSize", message: "must be at least 2048" })
  if (c.ctxMode !== "auto" && c.ctxMode !== "explicit") {
    issues.push({ path: "ctxMode", message: `must be "auto" or "explicit"` })
  }
  if (!["auto", "1", "2", "3", "4"].includes(c.parallel)) {
    issues.push({ path: "parallel", message: `must be "auto" or 1-4` })
  }
  if (c.otelEndpoint !== "") {
    const msg = validateEndpoint(c.otelEndpoint)
    if (msg !== "") issues.push({ path: "otelEndpoint", message: msg })
  }
  const headers = parseHeaders(c.otelHeaders)
  if (Result.isFailure(headers)) issues.push({ path: "otelHeaders", message: headers.failure.message })
  if (c.otelSampleRatio < 0 || c.otelSampleRatio > 100) {
    issues.push({ path: "otelSampleRatio", message: "must be from 0 to 100" })
  }
  for (const [name, r] of [
    ["memory.systemReserve", c.systemReserve],
    ["memory.acceleratorReserve", c.acceleratorReserve]
  ] as const) {
    if (r.percent < 0 || r.percent > 100 || r.minimumGb < 0) {
      issues.push({ path: name, message: "must be a percent from 0 to 100 and a non-negative minimum" })
    }
  }
  return issues
}

/** An invalid persisted or proposed configuration. */
export class InvalidError extends Data.TaggedError("InvalidError")<{
  readonly root: string
  readonly issues: ReadonlyArray<Issue>
}> {
  override get message(): string {
    return `Invalid LocalBase configuration in ${join(this.root, "local-base.db")}: ${summary(this.issues)}. Repair the invalid row or run \`local-base configure\`.`
  }
}

/** Validates a config for saving (row rules, models, eligibility); undefined when it is valid. */
export const check = (c: Config, cat: Catalog): InvalidError | undefined => {
  const issues = [...validateRow(c), ...validateModels(c, cat, true)]
  return issues.length > 0 ? new InvalidError({ root: c.root, issues }) : undefined
}

/**
 * The configuration as commands print it (secrets omitted). eff, when given, is the effective
 * exporter setting (OTEL_* applied). Keys are in the order Go's json.Marshal of a map writes them.
 */
export const publicConfig = (c: Config, eff?: OtelConfig): Record<string, unknown> => {
  const dir = (k: string) => join(c.root, "models", k)
  const parallel: string | number = c.parallel !== "auto" ? c.parallel.charCodeAt(0) - 48 : c.parallel
  const persisted = sanitizedEndpoint(c.otelEndpoint)
  let enabled = c.otelEndpoint !== ""
  let source = "persistent"
  let endpoint = persisted
  let sampler = "parentbased_traceidratio"
  let ratio = c.otelSampleRatio / 100
  if (eff !== undefined) {
    enabled = eff.enabled
    source = eff.source
    endpoint = eff.displayEndpoint
    sampler = eff.sampler
    ratio = eff.sampleRatio
  }
  if (!enabled) source = "disabled"
  const ids = (k: string) => c.selected[k] ?? null
  const active = (k: string) => c.active[k] ?? ""
  // store.MemoryReserve is a struct: percent, then minimumGb.
  const reserve = (r: Config["systemReserve"]) => goStruct({ percent: r.percent, minimumGb: r.minimumGb })
  return {
    activeImageModel: active("image"),
    activeLlmModel: active("llm"),
    activeSttModel: active("stt"),
    activeTtsModel: active("tts"),
    activeVideoModel: active("video"),
    ctxMode: c.ctxMode,
    ctxSize: c.ctxSize,
    hfTokenConfigured: c.hfToken !== "",
    host: c.host,
    imageModelsDir: dir("image"),
    llmModelsDir: dir("llm"),
    memory: { acceleratorReserve: reserve(c.acceleratorReserve), systemReserve: reserve(c.systemReserve) },
    observability: {
      enabled,
      endpoint,
      persistedEndpoint: persisted,
      sampleRatio: ratio,
      sampler,
      source
    },
    parallel,
    port: c.port,
    root: c.root,
    selectedImageModels: ids("image"),
    selectedLlmModels: ids("llm"),
    selectedSttModels: ids("stt"),
    selectedTtsModels: ids("tts"),
    selectedVideoModels: ids("video"),
    sttHost: c.sttHost,
    sttModelsDir: dir("stt"),
    sttPort: c.sttPort,
    ttsModelsDir: dir("tts"),
    videoModelsDir: dir("video")
  }
}

/**
 * Settings saved by an earlier release can name a model that has since left the built-in catalog
 * without its files being installed. Those are kept as user entries before validation so the
 * settings stay valid, and cat is reloaded in place (TS keepFormerCatalogSelections).
 */
export const keepFormerSelections = Effect.fn("conf.keepFormerSelections")(function* (
  rootDir: string,
  c: Config,
  cat: Catalog
) {
  const ids = [...KINDS.flatMap((k) => c.selected[k] ?? []), ...KINDS.map((k) => c.active[k] ?? "")]
  const missing = missingFormerIds(ids, (id) => cat.byId(id) !== undefined)
  if (missing.length === 0) return
  const written = yield* adoptFormerEntries(rootDir, missing)
  if (written.length === 0) return
  const next = yield* Effect.result(loadRoot(rootDir))
  if (Result.isSuccess(next)) cat.replace(next.success)
})
