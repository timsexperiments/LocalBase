// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `models search | add hf: | remove-entry`. */
import { Effect, Result } from "effect"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { loadRoot } from "../catalog/feed.ts"
import { decodeStrict, type Spec, totalArtifactBytes } from "../catalog/spec.ts"
import { LOAD_DEFAULTS } from "../conf/conf.ts"
import { thisMachine } from "../library/thisMachine.ts"
import { type Env, hostFor, machineOf, openEnv } from "./env.ts"
import { readEnv } from "./readenv.ts"
import { userEntryPath } from "../catalog/user.ts"
import { type Ctx, inputf } from "../cli/cli.ts"
import { tableLines } from "../cli/table.ts"
import { ConflictError, type Resolved, resolveHubEntry } from "../hub/discovery.ts"
import type { Entry } from "../hub/entry.ts"
import { ADDABLE_KINDS, Client, parseReference, fitOf, SHA_RE, discover } from "../hub/hub.ts"
import type { Reference } from "../hub/reference.ts"
import { hfToken } from "../hub/settings.ts"
import { type Start, startOf, TRUST_NOTICE } from "../hub/starts.ts"
import { thisDevice } from "../library/deviceBackends.ts"
import { addToCatalog, EntryNotRemovableError, removeFromCatalog } from "../library/hubModels.ts"
import { capabilityLabel, formatFileSize, thousands } from "../meta/labels.ts"
import { validId } from "../models/model.ts"
import * as root from "../root/root.ts"
import * as Store from "../store/store.ts"
import { quoted, printable } from "../termsafe/termsafe.ts"
import { type Cmd, withEnv } from "./common.ts"
import { refreshGateway } from "./gateway.ts"
import { intOpt } from "./options.ts"
import { installModel } from "./provision.ts"

/** A download count in short form: 1.2M, 3.4k, 999. */
const compactCount = (v: number): string => {
  if (v >= 1e6) return (v / 1e6).toFixed(1) + "M"
  if (v >= 1e3) return (v / 1e3).toFixed(1) + "k"
  return String(v)
}

/**
 * The root's saved configuration, or undefined when it has none. The database is opened read-only, because a search
 * writes nothing, and a failure only warns: searching needs no token.
 */
const savedConfig = (c: Ctx, rootDir: string) =>
  Effect.gen(function* () {
    const db = join(rootDir, "local-base.db")
    if (!existsSync(db)) return undefined
    const read = yield* Effect.result(
      Effect.scoped(
        Effect.gen(function* () {
          const st = yield* Effect.acquireRelease(Store.openReadOnlyQuiet(db), (s) => Effect.ignore(s.close))
          return yield* st.loadConfig()
        })
      )
    )
    if (Result.isSuccess(read)) return read.success
    if (!(read.failure instanceof Store.NotConfiguredError)) {
      c.error`Could not read this root's configuration, so searching without its Hugging Face token and memory settings: ${read.failure}`
    }
    return undefined
  })

const NOTHING_FOUND: Readonly<Record<string, string>> = {
  llm: "No GGUF models on Hugging Face match that search.",
  stt: "No speech recognition models on Hugging Face match that search.",
  image: "No text-to-image models on Hugging Face match that search."
}

const searchHub = (c: Ctx, kind: string, query: string, limit: number) =>
  Effect.gen(function* () {
    const dir = yield* root.canonical(yield* root.resolve(c.global.root))
    const saved = yield* savedConfig(c, dir)
    const client = new Client({ root: dir, token: yield* hfToken(saved?.hfToken ?? "") })
    const details = c.bool("preview")
      ? yield* discover(
          client,
          yield* loadRoot(dir),
          kind,
          query,
          yield* thisMachine(yield* hostFor, new root.Root(dir), saved ?? LOAD_DEFAULTS),
          limit,
          12,
          yield* thisDevice(new root.Root(dir))
        )
      : undefined
    const { hits, cached } = details ?? (yield* client.search(kind, query, limit))
    return { hits, cached, details }
  })

type Found = Effect.Success<ReturnType<typeof searchHub>>

const printHits = (c: Ctx, kind: string, { hits, cached, details }: Found): void => {
  if (hits.length === 0) c.info`${NOTHING_FOUND[kind] ?? ""}`
  else {
    const rows: Array<Array<string>> = [["MODEL", "DOWNLOADS", "LICENSE", "PIPELINE", "GATED", "LIKELY KIND"]]
    for (const h of hits) {
      rows.push([
        printable(h.repo),
        compactCount(h.downloads),
        printable(h.license ?? "-"),
        printable(h.pipelineTag ?? "-"),
        h.gated ? "yes" : "-",
        h.likely.label
      ])
    }
    for (const line of tableLines(rows)) c.info`${line}`
    c.info``
    if (details) printPreviews(c, details.hits)
    c.info`Add one with: local-base models add hf:<org>/<repo>[:<file-or-quant>]`
    if (hits.some((h) => h.gated)) {
      c.info`Gated repositories need their terms accepted at https://huggingface.co/<org>/<repo> and a saved Hugging Face token.`
    }
  }
  if (cached) c.info`(Results from the local cache.)`
}

/** The backend of a model, and how to try one when none would be chosen. */
const startText = (start: Start, modelId: string): string =>
  start.tryBackendId === null
    ? start.message
    : `${start.message} To try it once added: local-base models backend ${modelId} --set ${start.tryBackendId}`

const printPreviews = (c: Ctx, hits: NonNullable<Found["details"]>["hits"]): void => {
  c.info`Estimates only, from what Hugging Face publishes. Nothing has been run.`
  for (const hit of hits) {
    const options = hit.preview
    const pick = options?.choices.find((f) => f.path === options.defaultPath)
    const summary = pick
      ? pick.path + " · " + formatFileSize(pick.sizeBytes) + " · " + (pick.fit?.verdict ?? "fit unknown")
      : (hit.reason ?? (options ? "choose a file" : "not previewed"))
    c.info`${printable(hit.repo)}  ${printable(summary)}`
    if (pick?.start?.warn === true) c.info`  ${printable(startText(pick.start, pick.modelId))}`
  }
}

const searchResults = ({ hits, details }: Found) =>
  hits.map((h, index) => {
    const r: Record<string, unknown> = {
      repo: h.repo,
      downloads: h.downloads,
      license: h.license,
      pipelineTag: h.pipelineTag,
      likelyKind: h.likely.label,
      kind: h.likely.kind,
      gated: h.gated,
      addable: h.likely.kind !== null
    }
    const expanded = details?.hits[index]
    if (expanded) {
      r["preview"] = expanded.preview
      r["reason"] = expanded.reason
      r["reasonCode"] = expanded.reasonCode ?? null
      r["catalog"] = expanded.catalog
    }
    if (h.likes !== undefined) r["likes"] = h.likes
    return r
  })

const modelsSearch = (): Cmd => ({
  name: "search",
  summary: "Search Hugging Face for candidate models by format and task",
  usage: "[query...]",
  maxArgs: 20,
  examples: [
    "local-base models search qwen coder",
    "local-base --json models search gemma --limit 5",
    "local-base models search --kind stt"
  ],
  options: [
    {
      name: "kind",
      value: "<llm|stt|image>",
      help: "What to search for: GGUF language models (default), whisper.cpp speech models or text-to-image checkpoints"
    },
    {
      name: "preview",
      bool: true,
      help: "Inspect file options, sizes and estimated fit for up to 12 candidate repositories"
    },
    { name: "limit", value: "<count>", help: "Number of results (default 20, at most 100)" }
  ],
  run: (c) =>
    Effect.gen(function* () {
      const kind = c.has("kind") ? c.string("kind") : "llm"
      if (!ADDABLE_KINDS.includes(kind))
        return yield* inputf(`kind: Invalid option: expected one of "llm"|"stt"|"image"`)
      const limit = (yield* intOpt(c, "limit", 1, 100)) ?? 20
      const query = c.args.join(" ")
      const found = yield* searchHub(c, kind, query, limit)
      printHits(c, kind, found)
      return { query, kind, cached: found.cached, results: searchResults(found) }
    })
})

/** What a Hub reference would add to the user catalog; nothing is written. */
const resolveEntry = (e: Env, { repo, selector }: Reference, id: string, expectedRevision: string) =>
  Effect.gen(function* () {
    const client = new Client({ root: e.root.dir, token: yield* hfToken(e.config.hfToken) })
    const resolved = yield* resolveHubEntry(client, e.catalog, repo, selector, id).pipe(
      Effect.mapError((err) =>
        err instanceof ConflictError
          ? inputf(
              `${quoted(err.modelId)} is already a ${err.owner} catalog model. Choose another id with --id, or patch the existing entry by hand in catalog.d (see docs/user-catalog.md).`
            )
          : err
      )
    )
    if (expectedRevision !== "" && resolved.entry.revision.toLowerCase() !== expectedRevision.toLowerCase())
      return yield* inputf("Hub revision changed. Preview the model again before adding it.")
    return resolved
  })

const printEntry = (c: Ctx, entry: Entry, model: Spec, verb: string, path: string, start: Start | null): void => {
  c.info`${verb} ${model.modelId} (${model.displayName})`
  c.info`  From:          ${entry.repo} at ${entry.revision}`
  for (const f of entry.weights) {
    c.info`  File:          ${f.path} (${formatFileSize(f.size)}, sha256 ${f.sha256.slice(0, 12)}…)`
  }
  if (entry.projector !== undefined) c.info`  Projector:     ${entry.projector.path} (image input)`
  c.info`  License:       ${entry.license ?? "not stated"} (${model.commercialStatus})`
  c.info`  Pipeline:      ${entry.pipelineTag ?? "not stated"}`
  if (entry.kind === "llm") {
    const ctxText =
      entry.contextLength !== undefined ? thousands(entry.contextLength) + " tokens" : "unknown until installed"
    c.info`  Context:       ${ctxText}`
  }
  c.info`  Capabilities:  ${model.capabilities.map((cp) => capabilityLabel(cp.id)).join(", ")} (declared)`
  if (entry.detected.length > 0) {
    c.info`                 ${entry.detected.map(capabilityLabel).join(", ")} (detected from the chat template; unverified until tested)`
  }
  c.info`  Catalog:       User entry, not qualified by LocalBase (${path})`
  if (start !== null) c.info`  Backend:       ${printable(startText(start, model.modelId))}`
  c.info`  Trust:         ${TRUST_NOTICE}`
}

const entryResult = (
  entry: Entry,
  model: Spec,
  path: string,
  replaced: boolean,
  installedPath: string | null,
  start: Start | null
) => ({
  modelId: model.modelId,
  path,
  repo: entry.repo,
  revision: entry.revision,
  license: entry.license,
  pipelineTag: entry.pipelineTag,
  files: entry.weights.map((f) => ({ path: f.path, sizeBytes: f.size, sha256: f.sha256 })),
  projector: entry.projector?.path ?? null,
  declaredCapabilities: model.capabilities.map((cp) => cp.id),
  detectedCapabilities: entry.detected,
  contextWindowTokens: entry.contextLength ?? null,
  start,
  replaced,
  installedPath
})

const startFor = (e: Env, { spec, described }: Resolved) =>
  Effect.map(thisDevice(e.root), (device) => startOf(device, spec, described))

const previewEntry = (c: Ctx, e: Env, resolved: Resolved) =>
  Effect.gen(function* () {
    const { entry, spec, replaced } = resolved
    const start = yield* startFor(e, resolved)
    const path = yield* Effect.fromResult(userEntryPath(e.root.dir, entry.modelId))
    const model = yield* Effect.fromResult(decodeStrict(spec))
    const fit = fitOf(e.catalog, spec, yield* machineOf(e))
    printEntry(c, entry, model, replaced ? "Would update" : "Would add", path, start)
    c.info`  Total files:   ${formatFileSize(totalArtifactBytes(model))} including companions`
    c.info`  Memory:        ${fit?.message ?? "unknown"}`
    c.info`No entry or weights saved. Nothing has been run.`
    return {
      dryRun: true,
      fit,
      artifacts: model.artifacts,
      totalBytes: totalArtifactBytes(model),
      unchecked: ["runtime", "memory_admission", "inference"],
      ...entryResult(entry, model, path, replaced, null, start)
    }
  })

const addEntry = (c: Ctx, e: Env, resolved: Resolved) =>
  Effect.gen(function* () {
    const start = yield* startFor(e, resolved)
    const { entry, model, path, replaced } = yield* addToCatalog(e.root.dir, e.catalog, resolved)
    yield* e.audit.change("discovery", "add", "model", model.modelId)
    printEntry(c, entry, model, replaced ? "Updated" : "Added", path, start)
    let installed: string | null = null
    if (c.optBool("install") === true) {
      installed = yield* installModel(c, e, model.modelId)
      c.info`Installed: ${installed}`
    } else {
      c.info`Install it with: local-base models install ${model.modelId}`
    }
    yield* refreshGateway(c, e.root)
    const result = entryResult(entry, model, path, replaced, installed, start)
    e.audit.withResult(result)
    return result
  })

const modelsAdd = (): Cmd => ({
  name: "add",
  summary: "Add a GGUF, whisper.cpp or Stable Diffusion model from Hugging Face to the user catalog",
  usage: "<reference>",
  minArgs: 1,
  maxArgs: 1,
  examples: [
    "local-base models add hf:Qwen/Qwen2.5-0.5B-Instruct-GGUF:q4_k_m --dry-run",
    "local-base models add hf:Qwen/Qwen2.5-0.5B-Instruct-GGUF:q4_k_m",
    "local-base models add hf:ggml-org/gemma-3-4b-it-GGUF --install",
    "local-base models add hf:ggerganov/whisper.cpp:ggml-small-q8_0.bin",
    "local-base models add hf:stable-diffusion-v1-5/stable-diffusion-v1-5:v1-5-pruned-emaonly.safetensors"
  ],
  options: [
    {
      name: "dry-run",
      bool: true,
      help: "Preview pinned files, capabilities and estimated memory fit without adding or installing"
    },
    { name: "expect-revision", value: "<commit>", help: "Stop if the resolved Hub commit differs from the preview" },
    { name: "install", bool: true, help: "Download the model after adding it" },
    { name: "id", value: "<model-id>", help: "Catalog id to use instead of one derived from the file name" }
  ],
  run: (c) =>
    Effect.scoped(
      Effect.gen(function* () {
        const preview = c.bool("dry-run")
        if (preview && c.bool("install")) return yield* inputf("Use --dry-run without --install.")
        const expected = c.string("expect-revision")
        if (c.has("expect-revision") && !SHA_RE.test(expected))
          return yield* inputf("Expected a full 40-character Hub commit.")
        const id = c.string("id")
        if (c.has("id") && !validId(id)) return yield* inputf("id: use lowercase letters, digits, '.', '_' and '-'")
        const ref = yield* Effect.fromResult(parseReference(c.args[0] ?? ""))
        const e = preview ? yield* readEnv(c.global.root, false) : yield* openEnv(c.global.root, c.stderr)
        const resolved = yield* resolveEntry(e, ref, id, expected)
        return preview ? yield* previewEntry(c, e, resolved) : yield* addEntry(c, e, resolved)
      })
    )
})

const modelsRemoveEntry = (): Cmd => ({
  name: "remove-entry",
  summary: "Remove a model's user catalog file (downloaded files stay)",
  usage: "<modelId>",
  minArgs: 1,
  maxArgs: 1,
  examples: ["local-base models remove-entry qwen2.5-0.5b-instruct-q4_k_m"],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const id = c.args[0] ?? ""
      const removed = yield* removeFromCatalog(e.root.dir, e.catalog, e.config, id).pipe(
        Effect.mapError((err) => (err instanceof EntryNotRemovableError ? inputf(err.message) : err))
      )
      yield* e.audit.change("discovery", "remove-entry", "model", id)
      c.info`Removed ${removed.path}`
      if (removed.restoredTier !== null) c.info`${id} now uses the ${removed.restoredTier} catalog entry again.`
      else {
        c.info`Downloaded model files were left in place in the models directory; delete them by hand to free the space.`
      }
      yield* refreshGateway(c, e.root)
      return { modelId: id, ...removed }
    })
  )
})

export { modelsAdd, modelsRemoveEntry, modelsSearch }
