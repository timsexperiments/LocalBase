// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `models search | add hf: | remove-entry` (cmd/localbase/hubcmd.go, TS models/commands/hf.ts). */
import { Effect, Result } from "effect"
import { existsSync } from "node:fs"
import { join } from "node:path"
import type { Catalog } from "../catalog/catalog.ts"
import { loadRoot } from "../catalog/feed.ts"
import { decodeStrict, totalArtifactBytes } from "../catalog/spec.ts"
import { memoryGB, openEnv, hostFor } from "./env.ts"
import { readEnv } from "./readenv.ts"
import { removeUserEntry, writeUserEntry, userEntryPath } from "../catalog/user.ts"
import { inputf, InputError } from "../cli/cli.ts"
import { ADDABLE_KINDS, Client, generateEntry, parseReference, fitOf, SHA_RE, discover } from "../hub/hub.ts"
import { toFixed1 } from "../jsjson/jsjson.ts"
import { capabilityLabel, formatFileSize, thousands } from "../meta/labels.ts"
import { validId } from "../models/model.ts"
import * as root from "../root/root.ts"
import * as Store from "../store/store.ts"
import { goQuote, printable } from "../termsafe/termsafe.ts"
import { type Cmd, withEnv } from "./common.ts"
import { installModel, progressReporter } from "./models.ts"

/** The saved token, else HF_TOKEN; sent only to the Hub. */
export const hubToken = (cfg: Pick<Store.Config, "hfToken"> | undefined): string =>
  cfg !== undefined && cfg.hfToken !== "" ? cfg.hfToken : (process.env["HF_TOKEN"] ?? "")

/** A download count as the TS table writes it: 1.2M, 3.4k, 999. */
export const compactCount = (v: number): string => {
  if (v >= 1e6) return toFixed1(v / 1e6) + "M"
  if (v >= 1e3) return toFixed1(v / 1e3) + "k"
  return String(v)
}

const DECIMAL_FLOAT = /^[+-]?(\d+(?:_\d+)*(?:\.(?:\d+(?:_\d+)*)?)?|\.\d+(?:_\d+)*)(?:e[+-]?\d+(?:_\d+)*)?$/i
const HEX_FLOAT = /^([+-]?)0x(_?[0-9a-f]+(?:_[0-9a-f]+)*)?(?:\.([0-9a-f]*))?p([+-]?\d+(?:_\d+)*)$/i

/**
 * Go's strconv.ParseFloat(s, 64): the number, or undefined where it returns an error (bad syntax,
 * or a finite number too large for a float64). It takes inf, infinity and nan in any case, digits
 * split by single underscores, and hex floats, which need a p exponent.
 */
export const parseFloatGo = (s: string): number | undefined => {
  if (/^[+-]?(inf|infinity)$/i.test(s)) return s.startsWith("-") ? -Infinity : Infinity
  if (/^nan$/i.test(s)) return NaN
  let n: number
  if (DECIMAL_FLOAT.test(s)) n = Number(s.replaceAll("_", ""))
  else {
    const m = HEX_FLOAT.exec(s)
    if (m === null) return undefined
    const whole = (m[2] ?? "").replaceAll("_", "")
    const frac = m[3] ?? ""
    if (whole === "" && frac === "") return undefined
    const exp = Number((m[4] ?? "").replaceAll("_", ""))
    n = parseInt(whole + frac, 16) * 2 ** (exp - 4 * frac.length)
    if (m[1] === "-") n = -n
  }
  return Number.isFinite(n) ? n : undefined
}

/** Go's int conversion test of --limit, n != float64(int(n)), as it runs on arm64 (int saturates). */
const notInt = (n: number): boolean => !Number.isInteger(n) || n < -(2 ** 63) || n > 2 ** 63

/** Go's ParseFloat range check of --limit, in zod's words. */
export const limitOf = (raw: string): number | InputError => {
  const t = raw.trim()
  const n = t === "" ? undefined : parseFloatGo(t)
  if (n === undefined) return inputf("limit: Invalid input: expected number, received NaN")
  if (notInt(n)) return inputf("limit: Invalid input: expected int, received number")
  if (n < 1) return inputf("limit: Too small: expected number to be >=1")
  if (n > 100) return inputf("limit: Too big: expected number to be <=100")
  return n
}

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
      let kind = "llm"
      if (c.has("kind")) {
        kind = c.string("kind")
        if (!ADDABLE_KINDS.includes(kind))
          return yield* inputf(`kind: Invalid option: expected one of "llm"|"stt"|"image"`)
      }
      let limit = 20
      if (c.has("limit")) {
        const n = limitOf(c.string("limit"))
        if (n instanceof InputError) return yield* n
        limit = n
      }
      const dir = yield* root.canonical(yield* root.resolve(c.global.root))
      let cfg: Store.Config | undefined
      const db = join(dir, "local-base.db")
      if (existsSync(db)) {
        // Only for a saved token, so a search goes on without one, and says so. Read-only: a search
        // writes nothing, and a read-write open would migrate the database. Quiet: whether it read a
        // copy means nothing to someone searching the Hub.
        const read = yield* Effect.result(
          Effect.scoped(
            Effect.gen(function* () {
              const st = yield* Effect.acquireRelease(Store.openReadOnlyQuiet(db), (s) => Effect.ignore(s.close))
              return yield* st.loadConfig()
            })
          )
        )
        if (Result.isSuccess(read)) cfg = read.success
        else if (!(read.failure instanceof Store.NotConfiguredError)) {
          c.error`Could not read this root's saved Hugging Face token, so searching without it: ${read.failure}`
        }
      }
      const query = c.args.join(" ")
      const client = new Client({ root: dir, token: hubToken(cfg) })
      const details = c.bool("preview")
        ? yield* discover(client, yield* loadRoot(dir), kind, query, memoryGB({ host: yield* hostFor }), limit, 12)
        : undefined
      const { hits, cached } = details ?? (yield* client.search(kind, query, limit))
      if (hits.length === 0) {
        if (kind === "llm") c.info`No GGUF models on Hugging Face match that search.`
        else if (kind === "stt") c.info`No speech recognition models on Hugging Face match that search.`
        else c.info`No text-to-image models on Hugging Face match that search.`
      } else {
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
        // Widths in UTF-16 units, as padEnd counts them.
        const widths = (rows[0] ?? []).map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)))
        for (const row of rows) {
          const line = row
            .map((cell, i) => (i < row.length - 1 ? cell + " ".repeat((widths[i] ?? 0) - cell.length) : cell))
            .join("  ")
          c.info`${line}`
        }
        c.info``
        if (details) {
          c.info`File estimates only. Runtime support and inference are unverified.`
          for (const hit of details.hits) {
            const options = hit.preview
            const pick = options?.choices.find((f) => f.path === options.defaultPath)
            const summary = pick
              ? pick.path + " · " + formatFileSize(pick.sizeBytes) + " · " + (pick.fit?.verdict ?? "fit unknown")
              : (hit.reason ?? (options ? "choose a file" : "not previewed"))
            c.info`${printable(hit.repo)}  ${printable(summary)}`
          }
        }
        c.info`Add one with: local-base models add hf:<org>/<repo>[:<file-or-quant>]`
        if (hits.some((h) => h.gated)) {
          c.info`Gated repositories need their terms accepted at https://huggingface.co/<org>/<repo> and a saved Hugging Face token.`
        }
      }
      if (cached) c.info`(Results from the local cache.)`
      const results = hits.map((h, index) => {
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
      return { query, kind, cached, results }
    })
})

/** Refuses ids a built-in or remote entry owns; true when a user entry already has the id. */
export const userOwned = (cat: Catalog, modelId: string): boolean | InputError => {
  const s = cat.byId(modelId)
  if (s === undefined) return false
  if (s.origin !== "user") {
    return inputf(
      `${goQuote(modelId)} is already a ${s.origin} catalog model. Choose another id with --id, or patch the existing entry by hand in catalog.d (see docs/user-catalog.md).`
    )
  }
  return true
}

const owned = (cat: Catalog, id: string) => {
  const r = userOwned(cat, id)
  return r instanceof InputError ? Effect.fail(r) : Effect.succeed(r)
}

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
        if (id !== "") yield* owned(e.catalog, id)
        const client = new Client({ root: e.root.dir, token: hubToken(e.config) })
        const info = yield* client.modelInfo(ref.repo)
        if (expected && info.sha.toLowerCase() !== expected.toLowerCase())
          return yield* inputf("Hub revision changed. Preview the model again before adding it.")
        const entry = yield* Effect.fromResult(generateEntry(e.catalog, info, ref, id))
        const replaced = yield* owned(e.catalog, entry.modelId)
        const { path, spec: model } = preview
          ? {
              path: yield* Effect.fromResult(userEntryPath(e.root.dir, entry.modelId)),
              spec: yield* Effect.fromResult(decodeStrict(entry.spec))
            }
          : yield* writeUserEntry(e.root.dir, entry.spec)
        if (!preview) yield* e.audit.change("discovery", "add", "model", model.modelId)
        c.info`${preview ? (replaced ? "Would update" : "Would add") : replaced ? "Updated" : "Added"} ${model.modelId} (${model.displayName})`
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
        const declared = model.capabilities.map((cp) => cp.id)
        c.info`  Capabilities:  ${declared.map(capabilityLabel).join(", ")} (declared)`
        if (entry.detected.length > 0) {
          c.info`                 ${entry.detected.map(capabilityLabel).join(", ")} (detected from the chat template; unverified until tested)`
        }
        c.info`  Catalog:       User entry, not qualified by LocalBase (${path})`
        let installed: string | null = null
        const fit = preview ? fitOf(e.catalog, entry.spec, memoryGB(e)) : null
        if (preview) {
          c.info`  Total files:   ${formatFileSize(totalArtifactBytes(model))} including companions`
          c.info`  Memory:        ${fit?.message ?? "unknown"}`
          c.info`No entry or weights saved. Runtime support and inference are unverified.`
        } else if (c.optBool("install") === true) {
          const next = yield* Effect.result(loadRoot(e.root.dir))
          if (Result.isSuccess(next)) e.catalog.replace(next.success)
          installed = yield* installModel(e, model.modelId, progressReporter(c)())
          c.info`Installed: ${installed}`
        } else {
          c.info`Install it with: local-base models install ${model.modelId}`
        }
        const result = {
          ...(preview
            ? {
                dryRun: true,
                fit,
                artifacts: model.artifacts,
                totalBytes: totalArtifactBytes(model),
                unchecked: ["runtime", "memory_admission", "inference"]
              }
            : {}),
          modelId: model.modelId,
          path,
          repo: entry.repo,
          revision: entry.revision,
          license: entry.license,
          pipelineTag: entry.pipelineTag,
          files: entry.weights.map((f) => ({ path: f.path, sizeBytes: f.size, sha256: f.sha256 })),
          projector: entry.projector?.path ?? null,
          declaredCapabilities: declared,
          // Go's GenerateEntry starts Detected as []string{}, so it is [] when nothing was detected.
          detectedCapabilities: entry.detected,
          contextWindowTokens: entry.contextLength ?? null,
          replaced,
          installedPath: installed
        }
        if (!preview) e.audit.withResult(result)
        return result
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
          `${goQuote(id)} is selected. Deselect it first with \`local-base configure\`, then remove the entry.`
        )
      }
      const path = yield* removeUserEntry(e.root.dir, e.catalog, id)
      if (path === "") {
        if (s !== undefined) {
          return yield* inputf(
            `${goQuote(id)} is a ${s.origin} catalog model with no user file; there is nothing to remove.`
          )
        }
        return yield* inputf(`No user catalog entry named ${goQuote(id)}.`)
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
