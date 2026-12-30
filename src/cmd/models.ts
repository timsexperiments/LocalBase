// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `models`: list, show, install, remove, activate and cancel, plus the subcommands other files add. */
import { Effect, Result } from "effect"
import type { Spec } from "../catalog/spec.ts"
import { specJson, VIDEO_MODEL_REFUSAL, videoRunsAnywhere } from "../catalog/spec.ts"
import { type Ctx, inputf, type Option } from "../cli/cli.ts"
import { padLeft, padRight } from "../cli/table.ts"
import { enableInstalled } from "../conf/conf.ts"
import { deviceBackends } from "../library/deviceBackends.ts"
import { catalogInstalls, type InstalledModel, installedModels } from "../library/installed.ts"
import { GIB } from "../memory/estimate.ts"
import { detailLines, PLANNING_MINIMUM_NOTE } from "../meta/labels.ts"
import { features, MEASUREMENT_HARDWARE, modelJson, project, queryWithText, recommend, tier } from "../meta/meta.ts"
import { fixed1 } from "../obs/read.ts"
import type { Fit } from "../runtime/fit.ts"
import { freeNeededGb, observedFit } from "../runtime/fit.ts"
import { type Machine, VERDICTS } from "../memory/machine.ts"
import { cloneConfig } from "../store/config.ts"
import type { Voice } from "../store/store.ts"
import { quoted } from "../termsafe/termsafe.ts"
import { failedRead } from "./busy.ts"
import { type Cmd, KINDS, structDeep, withEnv } from "./common.ts"
import { changeConfig, type Env, machineOf, storeOf } from "./env.ts"
import { feedCommand } from "./feed.ts"
import { cancelGatewayInstall, refreshGateway } from "./gateway.ts"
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
import { installModel, modelsProvisionCommand, taskOptions, taskPlan } from "./provision.ts"
import { readEnv, withReadEnv } from "./readenv.ts"
import { modelsRemoveWeightsCommand } from "./weights.ts"

const KIND_OPTION: Option = { name: "kind", value: "<llm|stt|tts|image|video>", help: "Model kind" }

const kindArg = (c: Ctx) => {
  const k = c.string("kind")
  return k !== "" && !KINDS.includes(k)
    ? Effect.fail(inputf(`kind: Invalid option: expected one of "llm"|"stt"|"tts"|"image"|"video"`))
    : Effect.succeed(k)
}

/** The additive memory fields of CLI model listings. */
const memoryJSON = (f: Fit): Record<string, unknown> => ({
  minVramGb: f.minVramGb,
  gpuMemoryGb: f.gpuMemoryGb,
  minimumVramEstimateGb: f.minVramGb,
  memorySource: f.source,
  memoryLaunchShape: f.launchShape,
  observedPeakBytes: f.observedPeakBytes,
  fitVerdict: f.fit,
  freeMemoryNeededGb: freeNeededGb(f),
  systemMemoryGb: f.systemMemoryGb
})

/** A catalog spec with its `features` tags. */
const specJSON = (s: Spec, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...specJson(s),
  features: features(s),
  ...extra
})

/** The fit with the peaks this machine has seen; a peak read that fails names its step. */
export const cliFit = (e: Env, machine: Machine, s: Spec): Effect.Effect<Fit, unknown> =>
  Effect.flatMap(observedFit(e.store, e.catalog, s, machine), ({ fit, err }) =>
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

/** Two decimals, as the catalog states sizes. */
const fixed2 = (v: number) => v.toFixed(2)

export const modelsCommand = (): Cmd => ({
  name: "models",
  summary: "Browse and install models",
  sub: [
    modelsCatalog(),
    modelsRecommend(),
    modelsList(),
    modelsInstall(),
    modelsProvisionCommand(),
    modelsRemoveWeightsCommand(),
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

const modelsCancel = (): Cmd => ({
  name: "cancel",
  summary: "Stop an install the running gateway is doing",
  usage: "<modelId>",
  minArgs: 1,
  maxArgs: 1,
  examples: ["local-base models cancel qwen3.5-4b-q4_k_m"],
  run: withReadEnv(false, (c, e) =>
    Effect.gen(function* () {
      const id = c.args[0] ?? ""
      const op = yield* cancelGatewayInstall(e, id)
      if (op["state"] === "running") c.info`${id} is still stopping. It will show as cancelled in a moment.`
      else if (typeof op["detail"] === "string" && op["detail"] !== "") c.info`${op["detail"]}`
      return op
    })
  )
})

const SORTS = ["name", "size", "memory", "fit", "context"]

/** The catalog filters and sort the flags ask for. */
const catalogQuery = (c: Ctx) =>
  Effect.gen(function* () {
    const kind = yield* kindArg(c)
    const sort = c.string("sort")
    if (sort !== "" && !SORTS.includes(sort)) {
      return yield* inputf(`sort: Invalid option: expected one of "name"|"size"|"memory"|"fit"|"context"`)
    }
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
  })

/** The models a query picks, and how many there were to pick from. */
const queryCatalog = (e: Env, machine: Machine, q: URLSearchParams) =>
  Effect.gen(function* () {
    const kind = q.get("kind") ?? ""
    const input = {
      store: e.store,
      rootDir: e.root.dir,
      config: e.config,
      memory: machine,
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

const onGpu = (f: Fit): string => (f.gpuMemoryGb > 0 ? `, plus ${f.gpuMemoryGb} GiB on the GPU` : "")

const printCatalogModel = (c: Ctx, s: Spec, f: Fit): void => {
  c.info`${padRight(s.kind, 5)} | ${padRight(s.modelId, 38)} | size=${padRight(s.size, 10)} | plan_min=${padLeft(String(f.minVramGb), 3)} GiB ${padRight(f.source, 8)} | fit=${padRight(f.fit, 8)} | storage=${fixed2(s.storageGb)} GB | status=${s.commercialStatus}`
  let line = `      in=${s.inputModalities.join(",")} out=${s.outputModalities.join(",")} features=${features(s).join(",")}`
  if (s.qualificationState === "experimental") line += " qualification=experimental (unqualified)"
  if (s.trust !== "qualified") line += ` trust=${s.trust} source=${tier(s)}`
  c.info`${line}`
  for (const u of s.unsupportedCapabilities) c.info`      unsupported: ${u.id} (verified: ${u.reason})`
  if (f.source === "observed") {
    c.info`      memory: ${f.minVramGb} GiB (observed peak ${fixed1((f.observedPeakBytes ?? 0) / GIB)} GiB at ${f.launchShape}; ${f.referenceSource} ${fixed1(f.referenceBytes / GIB)} GiB)`
  }
  if (f.gpuMemoryGb > 0) c.info`      gpu memory: ${f.gpuMemoryGb} GiB`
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
    { name: "fits", bool: true, help: "Only models that can load on this machine, including tight fits" },
    {
      name: "fit",
      value: `<${VERDICTS.join("|")}>`,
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
  run: (c) => Effect.flatMap(catalogQuery(c), (query) => listCatalog(query)(c))
})

const listCatalog = (query: URLSearchParams) =>
  withReadEnv(false, (c, e) =>
    Effect.gen(function* () {
      const machine = yield* machineOf(e)
      const { picked, listed } = yield* queryCatalog(e, machine, query)
      const out: Array<Record<string, unknown>> = []
      for (const m of picked) {
        const s = e.catalog.byId(m.id)
        if (s === undefined) continue
        const f = yield* cliFit(e, machine, s)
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

const modelsRecommend = (): Cmd => ({
  name: "recommend",
  summary: "Recommend models by task or available VRAM",
  options: [KIND_OPTION, { name: "vram", value: "<GiB>", help: "Target VRAM in GiB" }, ...taskOptions],
  run: (c) =>
    Effect.scoped(
      Effect.gen(function* () {
        if (taskOptions.some((o) => c.has(o.name))) return yield* taskPlan(c)
        const kind = (yield* kindArg(c)) || "llm"
        const e = yield* readEnv(c.global.root, false)
        const vram = yield* c.int("vram")
        if (vram !== undefined && vram <= 0) return yield* inputf("vram: must be a positive integer")
        const machine = yield* machineOf(e)
        const backendFor = yield* deviceBackends(e.root, e.store)
        const runnable = yield* Effect.filter(e.catalog.all(), (s) =>
          Effect.map(backendFor(s), ({ runs }) => runs !== "no")
        )
        const picks = recommend(e.catalog, runnable, kind, machine, vram)
        const limit = vram ?? machine.totalGb
        c.info`Recommended ${kind.toUpperCase()} models for ${limit} GiB of ${vram === undefined ? "memory" : "GPU memory"}:`
        if (picks.length === 0) c.info`None. Run "local-base models catalog" to see what each model needs.`
        const out: Array<Record<string, unknown>> = []
        for (const s of picks) {
          const f = yield* cliFit(e, machine, s)
          c.info`- ${s.modelId} (${fixed2(s.storageGb)} GB, planning min ${f.minVramGb} GiB ${f.source}${onGpu(f)}, features=${features(s).join("/")})`
          out.push(specJSON(s, memoryJSON(f)))
        }
        return { kind, vramGb: limit, models: out }
      })
    )
})

const modelsList = (): Cmd => ({
  name: "list",
  summary: "List installed and imported models, and where each came from",
  options: [KIND_OPTION],
  run: (c) => Effect.flatMap(kindArg(c), (kind) => listInstalled(kind)(c))
})

const installedLine = (m: InstalledModel): string => {
  if (m.source === "catalog") return "catalog"
  if (m.source === "file") return "model file"
  return `imported from ${m.from}${m.complete ? "" : ", files missing"}`
}

const listInstalled = (kind: string) =>
  withEnv((c, e) =>
    Effect.gen(function* () {
      const found = yield* installedModels(e.root, e.catalog, storeOf(e), kind === "" ? KINDS : [kind])
      if (found.length === 0) {
        if (kind !== "") c.info`No installed ${kind.toUpperCase()} models found.`
        else c.info`No installed models found.`
      }
      for (const m of found) c.info`${kind === "" ? `${m.kind}:${m.id}` : m.id} (${installedLine(m)})`
      return { models: found }
    })
  )

const modelsInstall = (): Cmd => ({
  name: "install",
  summary: "Download and install a model",
  usage: "[modelId]",
  maxArgs: 1,
  examples: ["local-base models install qwen3.5-4b-q4_k_m", "local-base --non-interactive models install --all"],
  options: [{ name: "all", bool: true, help: "Install all selected models" }],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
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
          const done = yield* Effect.result(installModel(c, e, id))
          if (done._tag === "Failure") {
            c.error`Failed to install ${quoted(id)}: ${done.failure}`
            return yield* Effect.fail(done.failure)
          }
          yield* e.audit.change("models", "install", "model", id)
          c.info`Installed: ${done.success}`
          installed.push({ modelId: id, path: done.success })
        }
        yield* makeUsable(c, e, ids)
        yield* refreshGateway(c, e.root)
        c.info`\nAll selected models installed successfully.`
        return { installed }
      }
      const id = c.args[0]
      if (id === undefined) return yield* inputf("Provide a model ID or --all.")
      if (e.catalog.byId(id) === undefined) return yield* inputf(`Unknown model id: ${id}`)
      const path = yield* installModel(c, e, id)
      yield* e.audit.change("models", "install", "model", id)
      c.info`Installed: ${path}`
      yield* makeUsable(c, e, [id])
      yield* refreshGateway(c, e.root)
      return { installed: [{ modelId: id, path }] }
    })
  )
})

/** Selects each model just installed, and makes it the default of its kind when the current default cannot run. */
const makeUsable = (c: Ctx, e: Env, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    for (const spec of ids.flatMap((id) => e.catalog.byId(id) ?? [])) {
      const { kind, modelId } = spec
      const present = yield* catalogInstalls(e.root, e.catalog, kind)
      const isInstalled = (s: Spec) => present.includes(s.modelId)
      if (!enableInstalled(cloneConfig(e.config), spec, e.catalog, isInstalled)) continue
      const before = e.config.active[kind]
      yield* changeConfig(e, (saved) => {
        enableInstalled(saved, spec, e.catalog, isInstalled)
        return Result.succeed(undefined)
      })
      yield* e.audit.change("models", "enable", "model", modelId)
      if (e.config.active[kind] === before) continue
      yield* e.audit.change("default-models", "set", "model", modelId)
      c.info`${modelId} is now the default ${kind === "llm" ? "chat" : kind} model.`
    }
  })

const modelsShow = (): Cmd => ({
  name: "show",
  summary: "Show everything known about one model",
  usage: "<modelId>",
  minArgs: 1,
  maxArgs: 1,
  examples: ["local-base models show qwen3.5-4b-q4_k_m", "local-base --json models show whisper-large-v3-turbo"],
  run: withReadEnv(true, (c, e) =>
    Effect.gen(function* () {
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
          memory: yield* machineOf(e),
          voices,
          cli: true
        },
        s
      )
      if (problems.length > 0) return yield* Effect.fail(problems[0])
      const isDefault = KINDS.some((k) => e.config.active[k] === s.modelId)
      // The contributing file or feed position.
      const path = s.layerPath
      // On a GPU with its own memory, the placement decides what the next load asks for.
      const separate = !e.host.topology().unified
      const fit = s.kind === "llm" && separate && !c.global.json ? yield* machineFitLine(e, s.modelId) : undefined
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
