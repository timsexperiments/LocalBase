// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a root has installed. */
import { Effect } from "effect"
import * as fs from "node:fs"
import { extname, join } from "node:path"
import { redactUrl } from "../acquire/profiles.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { installation } from "../catalog/download.ts"
import { type Model, modelKind, modelSource } from "../models/model.ts"
import type { Root } from "../root/root.ts"
import { compareBytes } from "../shared/order.ts"
import type { Store } from "../store/handle.ts"
import { hasFiles, importedEntries } from "./library.ts"

const MODEL_EXTENSIONS = [".gguf", ".bin", ".onnx", ".safetensors", ".pth"]

/**
 * LooseModelFile reports whether a models directory entry is a model file someone placed there: a
 * regular file (or a link to one) with a model extension. Dot-prefixed entries are staging
 * (benchmark parts, partial downloads, checksum caches) and directories are never models, even when
 * their name ends in .gguf.
 */
export const looseModelFile = (dir: string, name: string): boolean => {
  if (name.startsWith(".")) return false
  if (!MODEL_EXTENSIONS.includes(extname(name))) return false
  try {
    return fs.statSync(join(dir, name)).isFile()
  } catch {
    return false
  }
}

/** A model a root has. */
export interface InstalledModel {
  readonly id: string
  readonly kind: string
  readonly source: "catalog" | "import" | "file"
  /** An import's Hugging Face repository, link or local path. */
  readonly from?: string
  /** False for an import whose files aren't all here. */
  readonly complete: boolean
}

/** Where an import came from. A definition added from elsewhere can hold a link with its secrets. */
const importOrigin = (m: Model): string => {
  const s = modelSource(m)
  if (s.kind === "huggingface") return `hf:${s.repo}${s.revision === "" ? "" : `@${s.revision}`}`
  if (s.url !== "") return redactUrl(s.url)
  return s.path || m.sourceUrl || "an unknown source"
}

/** The complete catalog installs of a kind. */
export const catalogInstalls = Effect.fn("library.catalogInstalls")(function* (r: Root, cat: Catalog, kind: string) {
  const out: Array<string> = []
  for (const s of cat.all()) {
    if (s.kind === kind && (yield* installation(s, r.modelsDir(kind))).complete) out.push(s.modelId)
  }
  return out
})

const looseFiles = (r: Root, cat: Catalog, kind: string): Array<string> => {
  const dir = r.modelsDir(kind)
  const known = new Set(cat.all().flatMap((s) => (s.kind === kind ? s.artifacts.map((a) => a.filename) : [])))
  try {
    return fs.readdirSync(dir).filter((name) => looseModelFile(dir, name) && !known.has(name))
  } catch {
    return []
  }
}

/** The root's catalog installs, imports and loose model files of the given kinds, by kind and id. */
export const installedModels = Effect.fn("library.installedModels")(function* (
  r: Root,
  cat: Catalog,
  store: Store,
  kinds: ReadonlyArray<string>
) {
  const imports = yield* importedEntries(r.dir, store)
  const out: Array<InstalledModel> = []
  for (const kind of kinds) {
    for (const id of yield* catalogInstalls(r, cat, kind)) out.push({ id, kind, source: "catalog", complete: true })
    for (const id of looseFiles(r, cat, kind)) out.push({ id, kind, source: "file", complete: true })
    for (const e of imports) {
      if (modelKind(e.model) !== kind) continue
      out.push({ id: e.model.id, kind, source: "import", from: importOrigin(e.model), complete: hasFiles(e) })
    }
  }
  return out.sort((a, b) => compareBytes(a.kind, b.kind) || compareBytes(a.id, b.id))
})
