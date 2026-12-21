// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a root has installed (internal/library/installed.go). */
import { Effect } from "effect"
import * as fs from "node:fs"
import { extname, join } from "node:path"
import type { Catalog } from "../catalog/catalog.ts"
import { installation } from "../catalog/download.ts"
import type { Root } from "../root/root.ts"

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

/**
 * Installed lists the root's complete catalog installs plus loose model files, of kind or of each of
 * kinds when kind is "" (then as `kind:name`), sorted.
 */
export const installed = Effect.fn("library.installed")(function* (
  r: Root,
  cat: Catalog,
  kinds: ReadonlyArray<string>,
  kind: string
) {
  const found: Array<string> = []
  for (const k of kinds) {
    if (kind !== "" && k !== kind) continue
    const dir = r.modelsDir(k)
    let entries: Array<string>
    try {
      entries = fs.readdirSync(dir).sort()
    } catch {
      continue
    }
    const known = new Set<string>()
    const names: Array<string> = []
    for (const s of cat.all()) {
      if (s.kind !== k) continue
      for (const a of s.artifacts) known.add(a.filename)
      if ((yield* installation(s, dir)).complete) names.push(s.modelId)
    }
    for (const name of entries) if (looseModelFile(dir, name) && !known.has(name)) names.push(name)
    for (const n of names) found.push(kind === "" ? `${k}:${n}` : n)
  }
  return found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
})
