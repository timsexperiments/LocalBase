// A model with its real header and zeros for weights: a server loads it, and it takes almost no download or disk.
import { closeSync, ftruncateSync, openSync, writeSync } from "node:fs"

export interface HollowModel {
  readonly catalogEntry: string
  readonly file: string
  readonly headerBytes: number
  readonly headerSha256: string
}

interface CatalogEntry {
  readonly source: string
  readonly repositoryRevision: string
  readonly artifacts: ReadonlyArray<{ sourcePath: string; filename: string; expectedSizeBytes: number; sha256: string }>
}

export const catalogArtifact = async (catalogEntry: string, file: string) => {
  const path = new URL(`../../../assets/catalog/${catalogEntry}.json`, import.meta.url)
  const entry: CatalogEntry = await Bun.file(path).json()
  const artifact = entry.artifacts.find((candidate) => candidate.filename === file)
  if (!artifact) throw new Error(`${catalogEntry} has no ${file}.`)
  return { ...artifact, url: `${entry.source}/resolve/${entry.repositoryRevision}/${artifact.sourcePath}` }
}

export const downloadVerified = async (url: string, sha256: string, headers: Record<string, string> = {}) => {
  const response = await fetch(url, { headers })
  if (!response.ok) throw new Error(`Failed to download ${url}: HTTP ${response.status}.`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== sha256)
    throw new Error(`${url} does not match its checksum.`)
  return bytes
}

export const writeHollowModel = async (model: HollowModel, path: string) => {
  const { url, expectedSizeBytes } = await catalogArtifact(model.catalogEntry, model.file)
  const header = await downloadVerified(url, model.headerSha256, { Range: `bytes=0-${model.headerBytes - 1}` })
  const file = openSync(path, "w")
  writeSync(file, header)
  ftruncateSync(file, expectedSizeBytes)
  closeSync(file)
}
