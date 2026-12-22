// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `models`: list, show, install, remove, activate and cancel, plus the subcommands other files add. */
import { withOperation } from "../lease/lease.ts"
import { Manager } from "../service/manager.ts"
import { verifiedOwnerState } from "../service/status.ts"
import { checkSelected } from "./smoke.ts"
import { removeWeights } from "./weights.ts"
import { cloneConfig } from "../store/config.ts"
import { Effect } from "effect"
import type { Spec } from "../catalog/spec.ts"
import { specJson, VIDEO_MODEL_REFUSAL, videoRunsAnywhere } from "../catalog/spec.ts"
import { type Ctx, inputf, type Option, ReasonedError } from "../cli/cli.ts"
import { activateFirstInstall, canBeDefaultLlm, check, ineligible } from "../conf/conf.ts"
import * as instance from "../instance/instance.ts"
import { byId, InstallFailed } from "../install/byid.ts"
import type { Event as InstallEvent } from "../install/install.ts"
import { reason as installReason } from "../install/reason.ts"
import { installed as libraryInstalled } from "../library/installed.ts"
import { GIB } from "../memory/estimate.ts"
import { detailLines, PLANNING_MINIMUM_NOTE } from "../meta/labels.ts"
import { features, MEASUREMENT_HARDWARE, modelJson, project, queryWithText, recommend, tier } from "../meta/meta.ts"
import { fixed1 } from "../obs/read.ts"
import type { Fit } from "../runtime/fit.ts"
import { observedFit } from "../runtime/fit.ts"
import type { Voice } from "../store/store.ts"
import { quoted } from "../termsafe/termsafe.ts"
import { failedRead } from "./busy.ts"
import { type Cmd, KINDS, structDeep, withEnv } from "./common.ts"
import { type Env, memoryGB, openEnv, save, storeOf } from "./env.ts"
import { readEnv } from "./readenv.ts"
import { taskOptions, taskPlan } from "./taskPlan.ts"
import { commandError } from "./errors.ts"
import { feedCommand } from "./feed.ts"
import { modelsAdd, modelsRemoveEntry, modelsSearch } from "./hubcmd.ts"
import {
  modelsAddDefinitionCommand,
  modelsBackendCommand,
  modelsDeleteCommand,
  modelsExportCommand,
  modelsImportCommand,
  modelsInspectCommand
} from "./imports.ts"
import { machineFitLine, modelsPlacementCommand, showPlacementLines } from "./placement.ts"

const KIND_OPTION: Option = { name: "kind", value: "<llm|stt|tts|image|video>", help: "Model kind" }

const kindArg = (c: Ctx) => {
  const k = c.string("kind")
  return k !== "" && !KINDS.includes(k)
    ? Effect.fail(inputf(`kind: Invalid option: expected one of "llm"|"stt"|"tts"|"image"|"video"`))
    : Effect.succeed(k)
}

/** The additive memory fields of CLI model listings. */
export const memoryJSON = (f: Fit): Record<string, unknown> => ({
  minVramGb: f.minVramGb,
  minimumVramEstimateGb: f.minVramGb,
  memorySource: f.source,
  memoryLaunchShape: f.launchShape,
  observedPeakBytes: f.observedPeakBytes,
  fitVerdict: f.fit,
  systemMemoryGb: f.systemMemoryGb
})

/** A catalog spec plus the legacy features list, as a map. */
export const specJSON = (s: Spec, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...specJson(s),
  features: features(s),
  ...extra
})

/** The fit with the peaks this machine has seen; a peak read that fails names its step. */
export const cliFit = (e: Env, s: Spec, memGB: number): Effect.Effect<Fit, unknown> =>
  Effect.flatMap(observedFit(e.store, e.catalog, s, memGB), ({ fit, err }) =>
    err !== undefined
      ? Effect.fail(failedRead(`reading the memory peaks seen for ${s.modelId}`, err))
      : Effect.succeed(fit)
  )

/** The custom voices a speech model's page lists. */
export const cliVoices = (e: Env, s: Spec): Effect.Effect<ReadonlyArray<Voice>, unknown> => {
  if (s.kind !== "tts" || e.store === undefined) return Effect.succeed([])
  return e.store.voices().pipe(Effect.mapError((err) => failedRead("reading the custom voices", err)))
}

/** The note for a video model no supported computer can run. */
export const videoCatalogLine = (s: Spec): string =>
  s.videoRuntime !== undefined && !videoRunsAnywhere(s) ? VIDEO_MODEL_REFUSAL : ""

/** Left-justified in n characters. */
const padRight = (s: string, n: number) => s + " ".repeat(Math.max(0, n - [...s].length))
/** Right-justified in n characters. */
const padLeft = (s: string, n: number) => " ".repeat(Math.max(0, n - [...s].length)) + s

/** Two decimals, as the catalog states sizes. */
const fixed2 = (v: number) => v.toFixed(2)

/** The models subcommands. */
export const modelsCommand = (): Cmd => ({
  name: "models",
  summary: "Browse and install models",
  sub: [
    modelsCatalog(),
    modelsRecommend(),
    modelsList(),
    modelsInstall(),
    provision(),
    removeWeights(),
    modelsShow(),
    modelsAdd(),
    modelsSearch(),
    modelsRemoveEntry(),
    modelsImportCommand(),
    modelsBackendCommand(),
    modelsInspectCommand(),
    modelsExportCommand(),
    modelsAddDefinitionCommand(),
    modelsDeleteCommand(),
    feedCommand(),
    modelsPlacementCommand(),
    modelsForgetPeaks(),
    modelsCancel()
  ]
})

/**
 * The way out of a peak that no longer applies: admission uses the highest one seen, and nothing
 * else ever lowers it.
 */
const modelsForgetPeaks = (): Cmd => ({
  name: "forget-peaks",
  summary: "Forget the memory peaks seen for a model on this machine",
  usage: "<modelId>",
  minArgs: 1,
  maxArgs: 1,
  examples: ["local-base models forget-peaks whisper-large-v3-turbo"],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const id = c.args[0] ?? ""
      const n = yield* storeOf(e).forgetObservedPeaks(id)
      if (n === 0) c.info`No memory peaks are recorded for ${id}.`
      else {
        // It changes what admission allows this model, so it's on record, like placement.
        yield* e.audit.change("models", "forget-peaks", "model", id, ["count", n])
        c.info`Forgot ${n} memory peaks for ${id}. Its next load is sized from its estimate, and a model that is loaded now keeps recording.`
      }
      return { modelId: id, forgotten: n }
    })
  )
})

/**
 * Stops an install the running gateway is doing, as POST /_localbase/model-management does, and
 * answers with the same operation.
 */
const modelsCancel = (): Cmd => ({
  name: "cancel",
  summary: "Stop an install the running gateway is doing",
  usage: "<modelId>",
  minArgs: 1,
  maxArgs: 1,
  examples: ["local-base models cancel qwen3.5-4b-q4_k_m"],
  run: (c) =>
    Effect.scoped(
      Effect.gen(function* () {
        const e = yield* readEnv(c.global.root, false)
        // The cancel goes only to a proven gateway.
        const { client, state, detail } = yield* instance.dial(e.root)
        if (state === "unknown" || state === "invalid") {
          return yield* Effect.fail(
            commandError(
              `Cannot tell whether a gateway is running on this root: ${detail === "" ? "its lock could not be read" : detail}. Nothing changed.`
            )
          )
        }
        if (client === undefined) {
          return yield* Effect.fail(
            commandError(
              "No gateway is running on this root, so it isn't installing anything. An install started with local-base models install stops with Ctrl-C in its terminal."
            )
          )
        }
        const id = c.args[0] ?? ""
        const op = yield* cancelInstall(client, id)
        if (op["state"] === "running") c.info`${id} is still stopping. It will show as cancelled in a moment.`
        else if (typeof op["detail"] === "string" && op["detail"] !== "") c.info`${op["detail"]}`
        return op
      })
    )
})

const cancelInstall = (gw: instance.Client, modelId: string) =>
  Effect.gen(function* () {
    const a = yield* Effect.result(
      gw.post("/_localbase/model-management", { action: "cancel", modelId }, { timeoutMs: 10_000 })
    )
    if (a._tag === "Failure") {
      return yield* Effect.fail(
        commandError("A gateway is running on this root, but it did not answer. Nothing changed. Try again.")
      )
    }
    const status = a.success.status
    let out: unknown
    let decoded = true
    try {
      out = a.success.decode()
    } catch {
      decoded = false
    }
    const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
    if ((status === 200 || status === 202) && decoded && (isObj(out) || out === null)) return isObj(out) ? out : {}
    if ((status === 409 || status === 400) && isObj(out) && isObj(out["error"])) {
      const message = out["error"]["message"]
      if (typeof message === "string") return yield* Effect.fail(commandError(message))
    }
    return yield* Effect.fail(
      commandError(
        `The gateway running on this root did not accept this (HTTP ${status}). It may be an older version: run local-base restart.`
      )
    )
  })

const SORTS = ["name", "size", "memory", "fit", "context"]

/** The catalog filters and sort the flags ask for. */
const catalogQuery = (c: Ctx, kind: string, sort: string): URLSearchParams => {
  const q = new URLSearchParams()
  if (c.bool("fits")) q.append("fit", "fits,tight")
  else for (const f of c.strings("fit")) q.append("fit", f)
  for (const v of c.strings("capability")) q.append("capability", v)
  for (const v of c.strings("license")) q.append("license", v)
  q.set("q", c.string("search"))
  const inst = c.optBool("installed")
  if (inst !== undefined) q.set("installed", String(inst))
  q.set("sort", sort)
  if (c.bool("reverse")) q.set("reverse", "true")
  if (kind !== "") q.set("kind", kind)
  return q
}

/** The models a query picks, and how many there were to pick from. */
const queryCatalog = (e: Env, q: URLSearchParams, kind: string) =>
  Effect.gen(function* () {
    const input = {
      store: e.store,
      rootDir: e.root.dir,
      config: e.config,
      memoryGb: memoryGB(e),
      cli: true,
      catalog: e.catalog
    }
    const rows = []
    let listed = 0
    for (const s of e.catalog.all()) {
      if (
        (kind !== "" && s.kind !== kind) ||
        (s.qualificationState === "experimental" && !e.config.allowExperimental)
      ) {
        continue
      }
      listed++
      const { model, problems } = yield* project(input, s)
      if (problems.length > 0) return yield* Effect.fail(problems[0])
      rows.push(model)
    }
    const picked = queryWithText(rows, q, (m) => {
      const s = e.catalog.byId(m.id)
      return s === undefined ? [] : [s.family, s.provider, s.quant, s.size, s.catch, s.notes]
    })
    return { picked, listed }
  })

const printCatalogModel = (c: Ctx, s: Spec, f: Fit): void => {
  c.info`${padRight(s.kind, 5)} | ${padRight(s.modelId, 38)} | size=${padRight(s.size, 10)} | plan_min=${padLeft(String(f.minVramGb), 3)} GB ${padRight(f.source, 8)} | fit=${padRight(f.fit, 8)} | storage=${fixed2(s.storageGb)} GB | status=${s.commercialStatus}`
  let line = `      in=${s.inputModalities.join(",")} out=${s.outputModalities.join(",")} features=${features(s).join(",")}`
  if (s.qualificationState === "experimental") line += " qualification=experimental (unqualified)"
  if (s.trust !== "qualified") line += ` trust=${s.trust} source=${tier(s)}`
  c.info`${line}`
  for (const u of s.unsupportedCapabilities) c.info`      unsupported: ${u.id} (verified: ${u.reason})`
  if (f.source === "observed") {
    c.info`      memory: ${f.minVramGb} GB (observed peak ${fixed1(f.demandBytes / GIB)} GB at ${f.launchShape}; ${f.referenceSource} ${fixed1(f.referenceBytes / GIB)} GB)`
  }
  const video = videoCatalogLine(s)
  if (video !== "") c.info`      ${video}`
  c.info`      catch: ${s.catch}`
}

const modelsCatalog = (): Cmd => ({
  name: "catalog",
  summary: "List all supported models",
  examples: [
    "local-base models catalog --capability tool-calling --fits",
    "local-base models catalog --kind image --sort memory",
    "local-base models catalog --installed --search qwen --sort context"
  ],
  options: [
    KIND_OPTION,
    {
      name: "capability",
      value: "<id>",
      repeatable: true,
      help: "Only models with this effective capability (repeatable or comma-separated)"
    },
    { name: "fits", bool: true, help: "Only models that fit this machine, including tight fits" },
    {
      name: "fit",
      value: "<fits|tight|wont-fit>",
      repeatable: true,
      help: "Only models with this fit verdict (repeatable)"
    },
    { name: "installed", bool: true, help: "Only installed models (--no-installed: only models that are not)" },
    {
      name: "license",
      value: "<open|conditional|prohibited>",
      repeatable: true,
      help: "Only models with this commercial-use status (repeatable)"
    },
    { name: "search", value: "<text>", help: "Match id, name, and description" },
    {
      name: "sort",
      value: "<name|size|memory|fit|context>",
      help: "Sort by name, size, memory, fit, or context length"
    },
    { name: "reverse", bool: true, help: "Reverse the order" }
  ],
  run: (c) =>
    Effect.scoped(
      Effect.gen(function* () {
        const kind = yield* kindArg(c)
        const sort = c.string("sort")
        if (sort !== "" && !SORTS.includes(sort)) {
          return yield* inputf(`sort: Invalid option: expected one of "name"|"size"|"memory"|"fit"|"context"`)
        }
        const e = yield* readEnv(c.global.root, false)
        const memGB = memoryGB(e)
        const { picked, listed } = yield* queryCatalog(e, catalogQuery(c, kind, sort), kind)
        const out: Array<Record<string, unknown>> = []
        for (const m of picked) {
          const s = e.catalog.byId(m.id)
          if (s === undefined) continue
          const f = yield* cliFit(e, s, memGB)
          printCatalogModel(c, s, f)
          out.push(specJSON(s, { ...memoryJSON(f), trust: s.trust, catalogTier: tier(s) }))
        }
        if (out.length === 0 && listed > 0) c.info`No models match these filters.`
        if (out.length > 0) {
          c.info`plan_min: ${PLANNING_MINIMUM_NOTE} Each figure is at the model's reference launch (LLMs: up to an 8,192-token context, 1 request at a time); "measured" figures were recorded on ${MEASUREMENT_HARDWARE}. Run "local-base models show <id>" for the exact settings.`
        }
        return { models: out }
      })
    )
})

const modelsRecommend = (): Cmd => ({
  name: "recommend",
  summary: "Recommend models by task or available VRAM",
  options: [KIND_OPTION, { name: "vram", value: "<GB>", help: "Target VRAM in GB" }, ...taskOptions],
  run: (c) =>
    Effect.scoped(
      Effect.gen(function* () {
        if (taskOptions.some((o) => c.has(o.name))) return yield* taskPlan(c)
        const kind = (yield* kindArg(c)) || "llm"
        const e = yield* readEnv(c.global.root, false)
        let vram = memoryGB(e)
        const v = yield* c.int("vram")
        if (v !== undefined) {
          if (v <= 0) return yield* inputf("vram: must be a positive integer")
          vram = v
        }
        const picks = recommend(e.catalog, kind, vram)
        c.info`Recommended ${kind.toUpperCase()} models for <= ${vram}GB VRAM:`
        const out: Array<Record<string, unknown>> = []
        for (const s of picks) {
          const f = yield* cliFit(e, s, vram)
          c.info`- ${s.modelId} (${fixed2(s.storageGb)} GB, planning min ${f.minVramGb} GB ${f.source}, features=${features(s).join("/")})`
          out.push(specJSON(s, memoryJSON(f)))
        }
        return { kind, vramGb: vram, models: out }
      })
    )
})

const modelsList = (): Cmd => ({
  name: "list",
  summary: "List installed models",
  options: [KIND_OPTION],
  run: (c) =>
    Effect.scoped(
      Effect.gen(function* () {
        const kind = yield* kindArg(c)
        const e = yield* openEnv(c.global.root, c.stderr)
        const found = yield* libraryInstalled(e.root, e.catalog, KINDS, kind)
        if (found.length === 0) {
          if (kind !== "") c.info`No installed ${kind.toUpperCase()} models found.`
          else c.info`No installed models found.`
        }
        for (const f of found) c.info`${f}`
        return { models: found }
      })
    )
})

/**
 * Checks eligibility (conf.ineligible, with this configuration's opt-in) and installs one catalog
 * model (install.byId). A failed install carries its reason, for --json.
 */
export const installModel = (e: Env, id: string, report: (ev: InstallEvent) => void, weightBudget?: number) =>
  byId(
    {
      catalog: e.catalog,
      root: e.root,
      store: storeOf(e),
      started: e.config,
      weightBudget,
      ineligible: (s) => ineligible(s, e.config.allowExperimental)
    },
    id,
    report
  ).pipe(
    Effect.mapError((err) =>
      err instanceof InstallFailed ? new ReasonedError({ err: err.error, reason: installReason(err.error) }) : err
    )
  )

/** Prints download progress on a terminal. */
export const progressReporter = (c: Ctx) => (): ((ev: InstallEvent) => void) => {
  const tty = process.stderr.isTTY === true
  let last = -1
  return (ev) => {
    if (ev.kind === "download-progress") {
      if (tty && ev.percent !== last) {
        last = ev.percent
        process.stderr.write(`\r   Download progress: ${ev.percent}%`)
        if (ev.downloaded === ev.total) process.stderr.write("\n")
      }
    } else if (ev.kind === "verification-started") {
      c.info`Verifying checksum for ${ev.filename}...`
    }
  }
}

const modelsInstall = (): Cmd => ({
  name: "install",
  summary: "Download and install a model",
  usage: "[modelId]",
  maxArgs: 1,
  examples: ["local-base models install qwen3.5-4b-q4_k_m", "local-base --non-interactive models install --all"],
  options: [{ name: "all", bool: true, help: "Install all selected models" }],
  run: (c) =>
    Effect.scoped(
      Effect.gen(function* () {
        const e = yield* openEnv(c.global.root, c.stderr)
        const progress = progressReporter(c)
        const installed: Array<Record<string, string>> = []
        if (c.bool("all")) {
          const ids = KINDS.flatMap((k) => e.config.selected[k] ?? [])
          if (ids.length === 0) {
            c.info`No models selected in the configuration to install.`
            return { installed }
          }
          c.info`Installing all ${ids.length} selected models...`
          for (const id of ids) {
            if (e.catalog.byId(id) === undefined) {
              c.info`Skipping ${quoted(id)}: Model does not exist in the catalog.`
              continue
            }
            const done = yield* Effect.result(installModel(e, id, progress()))
            if (done._tag === "Failure") {
              c.error`Failed to install ${quoted(id)}: ${done.failure}`
              return yield* Effect.fail(done.failure)
            }
            yield* e.audit.change("models", "install", "model", id)
            c.info`Installed: ${done.success}`
            installed.push({ modelId: id, path: done.success })
          }
          yield* activateInstalled(c, e, ids)
          c.info`\nAll selected models installed successfully.`
          return e.audit.withResult({ installed })
        }
        const id = c.args[0]
        if (id === undefined) return yield* inputf("Provide a model ID or --all.")
        if (e.catalog.byId(id) === undefined) return yield* inputf(`Unknown model id: ${id}`)
        const path = yield* installModel(e, id, progress())
        yield* e.audit.change("models", "install", "model", id)
        c.info`Installed: ${path}`
        yield* activateInstalled(c, e, [id])
        return e.audit.withResult({ installed: [{ modelId: id, path }] })
      })
    )
})

/**
 * Makes the first of these chat models that can run the default when the current default cannot
 * (conf.activateFirstInstall).
 */
const activateInstalled = (c: Ctx, e: Env, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const present = yield* libraryInstalled(e.root, e.catalog, KINDS, "llm")
    const isInstalled = (s: Spec) => present.includes(s.modelId)
    for (const id of ids) {
      const s = e.catalog.byId(id)
      if (s === undefined || !activateFirstInstall(e.config, s, e.catalog, isInstalled)) continue
      yield* save(e, e.config)
      yield* e.audit.change("default-models", "set", "model", id)
      c.info`${id} is now the default LLM.`
      return
    }
  })

const modelsShow = (): Cmd => ({
  name: "show",
  summary: "Show everything known about one model",
  usage: "<modelId>",
  minArgs: 1,
  maxArgs: 1,
  examples: ["local-base models show qwen3.5-4b-q4_k_m", "local-base --json models show whisper-large-v3-turbo"],
  run: (c) =>
    Effect.scoped(
      Effect.gen(function* () {
        const e = yield* readEnv(c.global.root, true)
        const id = c.args[0] ?? ""
        const s = e.catalog.byId(id)
        if (s === undefined) return yield* inputf(`Unknown model id: ${id}`)
        const voices = yield* cliVoices(e, s)
        const { model: m, problems } = yield* project(
          {
            store: e.store,
            rootDir: e.root.dir,
            config: e.config,
            catalog: e.catalog,
            memoryGb: memoryGB(e),
            voices,
            cli: true
          },
          s
        )
        if (problems.length > 0) return yield* Effect.fail(problems[0])
        const isDefault = KINDS.some((k) => e.config.active[k] === s.modelId)
        // The contributing file or feed position.
        const path = s.layerPath
        const fit = s.kind === "llm" && !c.global.json ? yield* machineFitLine(e, s.modelId) : undefined
        for (let l of detailLines(m, m.device.installed, m.device.selected, isDefault, path)) {
          if (fit !== undefined && l.startsWith("  This machine:")) l = fit
          c.info`${l}`
        }
        // The CPU/GPU placement is text only: `models placement` gives it as JSON.
        if (s.kind === "llm" && !c.global.json) {
          for (const l of yield* showPlacementLines(e, s.modelId)) c.info`${l}`
        }
        return {
          model: structDeep(modelJson(m)),
          status: { installed: m.device.installed, enabled: m.device.selected, default: isDefault }
        }
      })
    )
})

/** The configuration with id selected for its kind, and made the default when asked. */
const withSelection = (cfg: Env["config"], spec: Spec, activate: boolean) => {
  const next = cloneConfig(cfg)
  const ids = next.selected[spec.kind] ?? []
  if (!ids.includes(spec.modelId)) next.selected[spec.kind] = [...ids, spec.modelId]
  if (activate) {
    next.active[spec.kind] = spec.modelId
    if (canBeDefaultLlm(spec) && next.defaultLlms) {
      next.defaultLlms = [spec.modelId, ...next.defaultLlms.filter((x) => x !== spec.modelId)]
    }
  }
  return next
}

/**
 * Installs, verifies and saves one model under the root's lease. expected is the default the plan
 * saw when the model is to become the default, undefined to leave the defaults.
 */
const selectModel = (
  c: Ctx,
  rootDir: string,
  kind: string,
  id: string,
  expected: string | null | undefined,
  { probe, weightBudget }: { readonly probe: boolean; readonly weightBudget: number | undefined }
) =>
  withOperation(
    rootDir,
    "provision model",
    Effect.gen(function* () {
      const e = yield* openEnv(rootDir, c.stderr)
      const spec = e.catalog.byId(id)
      if (!spec || spec.kind !== kind || !spec.artifacts.length)
        return yield* inputf("Catalog changed or missing artifacts. Preview again.")
      if (probe && e.config.installMissingModels)
        return yield* inputf("Disable installMissingModels before starting the service with a single-model plan.")
      const activate = expected !== undefined
      const invalid = check(withSelection(e.config, spec, activate), e.catalog)
      if (invalid) return yield* invalid
      const path = yield* installModel(e, id, progressReporter(c)(), weightBudget)
      yield* e.audit.change("models", "install", "model", id)
      const latest = yield* storeOf(e).loadConfig()
      if (activate && (latest.active[spec.kind] ?? null) !== expected)
        return yield* inputf("Default changed during installation. Files verified. Preview again to select.")
      yield* save(e, withSelection(latest, spec, activate))
      yield* e.audit.change("models", "provision", "model", id)
      return { e, path }
    })
  )

/** Starts the managed gateway if none runs, then sends the model a test request. */
const startAndCheck = (e: Env, id: string, task: string, api: string | null) =>
  Effect.gen(function* () {
    const state = yield* verifiedOwnerState(e.root)
    if (state.state !== "active") {
      const manager = yield* Manager.make
      const started = yield* Effect.result(manager.start(e.root, false, false))
      yield* e.audit.service("audit.service-started", started._tag === "Failure" ? started.failure : undefined)
      if (started._tag === "Failure") return yield* Effect.fail(started.failure)
      yield* manager.waitReady(e.root, 30000)
    }
    return yield* checkSelected(e, id, task, api)
  })

const provision = (): Cmd => ({
  name: "provision",
  summary: "Preview or install, verify and select one catalog model for a task",
  options: [
    ...taskOptions,
    {
      name: "start-and-check",
      bool: true,
      help: "Start a managed gateway if needed and test this LLM, potentially switching models and downloading a runtime"
    },
    { name: "vram", value: "<GB>", help: "Target VRAM ceiling" },
    { name: "apply", bool: true, help: "Install the pinned --model and save its selection" },
    { name: "select-only", bool: true, help: "Preserve the current default" }
  ],
  run: (c) =>
    Effect.scoped(
      Effect.gen(function* () {
        const apply = c.bool("apply")
        const probe = c.bool("start-and-check")
        if (probe && !["chat", "coding", "embeddings", "decisions"].includes(c.string("task")))
          return yield* inputf("--start-and-check supports chat, coding, embeddings and decisions.")
        if (apply && !c.string("model")) return yield* inputf("Preview first, then pin --model <id> with --apply.")
        const plan = yield* Effect.scoped(taskPlan(c))
        if (!plan.recommendedModelId || !("activeModels" in plan)) {
          if (apply) return yield* inputf("No eligible candidate. Preview without --apply to inspect reasons.")
          return plan
        }
        const id = plan.recommendedModelId
        const pick = plan.models.find((m) => m.modelId === id)!
        const activate = !c.bool("select-only") && !["decisions", "embeddings"].includes(plan.task)
        const previous = plan.activeModels[pick.kind] ?? null
        if (probe)
          c.info`May start a persistent service, download a runtime and switch the loaded model for a test request.`
        const changes = {
          startAndCheck: probe,
          initialize: !plan.initialized,
          select: id,
          previousDefault: previous,
          nextDefault: activate ? id : previous
        }
        if (activate) c.info`Default for ${pick.kind}: ${previous || "none"} → ${id}`
        else c.info`Select ${id} and preserve defaults.`
        if (!apply) {
          c.info`Preview only. Pin --model ${id} and add --apply to install and verify files.`
          return { ...plan, changes, applied: false }
        }
        const budget = yield* c.int("max-weights-mb")
        const { e, path } = yield* selectModel(c, plan.root, pick.kind, id, activate ? previous : undefined, {
          probe,
          weightBudget: budget === undefined ? undefined : budget * 1_000_000
        })
        c.info`Verified and selected ${id}.`
        if (probe) c.info`Inference check passed: ${yield* startAndCheck(e, id, plan.task, plan.api)}`
        return e.audit.withResult({
          changes,
          applied: true,
          path,
          verified: true,
          inferenceChecked: probe,
          root: e.root.dir
        })
      })
    )
})
