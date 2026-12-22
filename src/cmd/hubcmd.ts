// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `models search | add hf: | remove-entry`. */
import { Effect, Result } from "effect"
import { existsSync } from "node:fs"
import { join } from "node:path"
import type { Catalog } from "../catalog/catalog.ts"
import { loadRoot } from "../catalog/feed.ts"
import { decodeStrict, type Spec, totalArtifactBytes } from "../catalog/spec.ts"
import { type Env, hostFor, memoryGB, openEnv } from "./env.ts"
import { readEnv } from "./readenv.ts"
import { removeUserEntry, writeUserEntry, userEntryPath } from "../catalog/user.ts"
import { type Ctx, inputf, InputError } from "../cli/cli.ts"
import { ADDABLE_KINDS, Client, generateEntry, parseReference, fitOf, SHA_RE, discover } from "../hub/hub.ts"
import type { Reference } from "../hub/reference.ts"
import { hfToken } from "../hub/settings.ts"
import { capabilityLabel, formatFileSize, thousands } from "../meta/labels.ts"
import { validId } from "../models/model.ts"
import * as root from "../root/root.ts"
import * as Store from "../store/store.ts"
import { quoted, printable } from "../termsafe/termsafe.ts"
import { type Cmd, withEnv } from "./common.ts"
import { intOpt } from "./options.ts"
import { installModel, progressReporter } from "./models.ts"

/** A download count in short form: 1.2M, 3.4k, 999. */
const compactCount = (v: number): string => {
  if (v >= 1e6) return (v / 1e6).toFixed(1) + "M"
  if (v >= 1e3) return (v / 1e3).toFixed(1) + "k"
  return String(v)
}

/**
 * The root's saved token, or "" when it has none. The database is opened read-only, because a search
 * writes nothing, and a failure only warns: searching needs no token.
 */
const savedToken = (c: Ctx, rootDir: string) =>
  Effect.gen(function* () {
    const db = join(rootDir, "local-base.db")
    if (!existsSync(db)) return ""
    const read = yield* Effect.result(
      Effect.scoped(
        Effect.gen(function* () {
          const st = yield* Effect.acquireRelease(Store.openReadOnlyQuiet(db), (s) => Effect.ignore(s.close))
          return yield* st.loadConfig()
        })
      )
    )
    if (Result.isSuccess(read)) return read.success.hfToken
    if (!(read.failure instanceof Store.NotConfiguredError)) {
      c.error`Could not read this root's saved Hugging Face token, so searching without it: ${read.failure}`
    }
    return ""
  })

const NOTHING_FOUND: Readonly<Record<string, string>> = {
  llm: "No GGUF models on Hugging Face match that search.",
  stt: "No speech recognition models on Hugging Face match that search.",
  image: "No text-to-image models on Hugging Face match that search."
}

const searchHub = (c: Ctx, kind: string, query: string, limit: number) =>
  Effect.gen(function* () {
    const dir = yield* root.canonical(yield* root.resolve(c.global.root))
    const client = new Client({ root: dir, token: yield* hfToken(yield* savedToken(c, dir)) })
    const details = c.bool("preview")
      ? yield* discover(client, yield* loadRoot(dir), kind, query, memoryGB({ host: yield* hostFor }), limit, 12)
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
    const widths = (rows[0] ?? []).map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)))
    for (const row of rows) {
      const line = row.map((cell, i) => (i < row.length - 1 ? cell.padEnd(widths[i] ?? 0) : cell)).join("  ")
      c.info`${line}`
    }
    c.info``
    if (details) printPreviews(c, details.hits)
    c.info`Add one with: local-base models add hf:<org>/<repo>[:<file-or-quant>]`
    if (hits.some((h) => h.gated)) {
      c.info`Gated repositories need their terms accepted at https://huggingface.co/<org>/<repo> and a saved Hugging Face token.`
    }
  }
  if (cached) c.info`(Results from the local cache.)`
}

const printPreviews = (c: Ctx, hits: NonNullable<Found["details"]>["hits"]): void => {
  c.info`File estimates only. Runtime support and inference are unverified.`
  for (const hit of hits) {
    const options = hit.preview
    const pick = options?.choices.find((f) => f.path === options.defaultPath)
    const summary = pick
      ? pick.path + " · " + formatFileSize(pick.sizeBytes) + " · " + (pick.fit?.verdict ?? "fit unknown")
      : (hit.reason ?? (options ? "choose a file" : "not previewed"))
    c.info`${printable(hit.repo)}  ${printable(summary)}`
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

/** Refuses ids a built-in or remote entry owns; true when a user entry already has the id. */
const userOwned = (cat: Catalog, modelId: string): boolean | InputError => {
  const s = cat.byId(modelId)
  if (s === undefined) return false
  if (s.origin !== "user") {
    return inputf(
      `${quoted(modelId)} is already a ${s.origin} catalog model. Choose another id with --id, or patch the existing entry by hand in catalog.d (see docs/user-catalog.md).`
    )
  }
  return true
}

const owned = (cat: Catalog, id: string) => {
  const r = userOwned(cat, id)
  return r instanceof InputError ? Effect.fail(r) : Effect.succeed(r)
}

/** What a Hub reference would add to the user catalog; nothing is written. */
const resolveEntry = (e: Env, reference: Reference, id: string, expected: string) =>
  Effect.gen(function* () {
    if (id !== "") yield* owned(e.catalog, id)
    const client = new Client({ root: e.root.dir, token: yield* hfToken(e.config.hfToken) })
    const info = yield* client.modelInfo(reference.repo)
    if (expected && info.sha.toLowerCase() !== expected.toLowerCase())
      return yield* inputf("Hub revision changed. Preview the model again before adding it.")
    const entry = yield* Effect.fromResult(generateEntry(e.catalog, info, reference, id))
    return { entry, replaced: yield* owned(e.catalog, entry.modelId) }
  })

type Entry = Effect.Success<ReturnType<typeof resolveEntry>>["entry"]

const printEntry = (c: Ctx, entry: Entry, model: Spec, verb: string, path: string): void => {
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
}

const entryResult = (entry: Entry, model: Spec, path: string, replaced: boolean, installedPath: string | null) => ({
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
  replaced,
  installedPath
})

const previewEntry = (c: Ctx, e: Env, entry: Entry, replaced: boolean) =>
  Effect.gen(function* () {
    const path = yield* Effect.fromResult(userEntryPath(e.root.dir, entry.modelId))
    const model = yield* Effect.fromResult(decodeStrict(entry.spec))
    const fit = fitOf(e.catalog, entry.spec, memoryGB(e))
    printEntry(c, entry, model, replaced ? "Would update" : "Would add", path)
    c.info`  Total files:   ${formatFileSize(totalArtifactBytes(model))} including companions`
    c.info`  Memory:        ${fit?.message ?? "unknown"}`
    c.info`No entry or weights saved. Runtime support and inference are unverified.`
    return {
      dryRun: true,
      fit,
      artifacts: model.artifacts,
      totalBytes: totalArtifactBytes(model),
      unchecked: ["runtime", "memory_admission", "inference"],
      ...entryResult(entry, model, path, replaced, null)
    }
  })

const addEntry = (c: Ctx, e: Env, entry: Entry, replaced: boolean) =>
  Effect.gen(function* () {
    const { path, spec: model } = yield* writeUserEntry(e.root.dir, entry.spec)
    yield* e.audit.change("discovery", "add", "model", model.modelId)
    printEntry(c, entry, model, replaced ? "Updated" : "Added", path)
    let installed: string | null = null
    if (c.optBool("install") === true) {
      const next = yield* Effect.result(loadRoot(e.root.dir))
      if (Result.isSuccess(next)) e.catalog.replace(next.success)
      installed = yield* installModel(e, model.modelId, progressReporter(c)())
      c.info`Installed: ${installed}`
    } else {
      c.info`Install it with: local-base models install ${model.modelId}`
    }
    const result = entryResult(entry, model, path, replaced, installed)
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
        const { entry, replaced } = yield* resolveEntry(e, ref, id, expected)
        return preview ? yield* previewEntry(c, e, entry, replaced) : yield* addEntry(c, e, entry, replaced)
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
      const s = e.catalog.byId(id)
      const selected = Object.values(e.config.selected).some((ids) => ids.includes(id))
      // Removing the only entry for a selected model would leave a configuration naming a model the
      // catalog no longer has.
      if (selected && s !== undefined && s.origin === "user") {
        return yield* inputf(
          `${quoted(id)} is selected. Deselect it first with \`local-base configure\`, then remove the entry.`
        )
      }
      const path = yield* removeUserEntry(e.root.dir, e.catalog, id)
      if (path === "") {
        if (s !== undefined) {
          return yield* inputf(
            `${quoted(id)} is a ${s.origin} catalog model with no user file; there is nothing to remove.`
          )
        }
        return yield* inputf(`No user catalog entry named ${quoted(id)}.`)
      }
      yield* e.audit.change("discovery", "remove-entry", "model", id)
      c.info`Removed ${path}`
      const next = yield* loadRoot(e.root.dir)
      const r = next.byId(id)
      if (r !== undefined) c.info`${id} now uses the ${r.tier} catalog entry again.`
      else {
        c.info`Downloaded model files were left in place in the models directory; delete them by hand to free the space.`
      }
      return { modelId: id, path, restoredTier: r?.tier ?? null, selected }
    })
  )
})

export { modelsAdd, modelsRemoveEntry, modelsSearch }
