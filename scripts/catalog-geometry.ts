// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Writes assets/catalog/geometry.json: the GGUF geometry of each catalog LLM, by the SHA-256 of its
 * weights, read from the header of the pinned file. Run it after changing an LLM entry.
 *
 *   bun scripts/catalog-geometry.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { builtInCatalog } from "../src/catalog/catalog.ts"
import { downloadUrl } from "../src/catalog/download.ts"
import { primary, type Spec } from "../src/catalog/spec.ts"
import { type Geometry, readGeometrySync } from "../src/gguf/gguf.ts"

const HEADER_BYTES = 64 * 2 ** 20

const remoteGeometry = async (spec: Spec, dir: string): Promise<readonly [string, Geometry]> => {
  const weights = primary(spec)
  if (weights === undefined) throw new Error(`${spec.modelId} has no weights`)
  const response = await fetch(downloadUrl(spec, weights), { headers: { Range: `bytes=0-${HEADER_BYTES - 1}` } })
  if (response.status !== 206) throw new Error(`${spec.modelId}: expected part of the file, got ${response.status}`)
  const path = join(dir, `${spec.modelId}.gguf`)
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()))
  const geometry = readGeometrySync(path)
  if (geometry === undefined) throw new Error(`${spec.modelId}: no geometry in the first ${HEADER_BYTES} bytes`)
  return [weights.sha256, geometry]
}

const dir = mkdtempSync(join(tmpdir(), "catalog-geometry-"))
try {
  const llms = builtInCatalog().models.filter((m) => m.kind === "llm")
  const entries = await Promise.all(llms.map((m) => remoteGeometry(m, dir)))
  const out = join(import.meta.dir, "../assets/catalog/geometry.json")
  writeFileSync(out, JSON.stringify(Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1))), null, 2) + "\n")
} finally {
  rmSync(dir, { recursive: true })
}
