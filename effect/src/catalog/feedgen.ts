// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The published feeds, built from the catalog data files (internal/catalog/feedgen.go; Go's
 * `go run ./tools/catalog-feed` writes them to catalog/ at the repository root):
 *
 * - catalog/feed-v2.json: models plus annotations (status, capability marks, measured memory
 *   peaks, multi-file recipes);
 * - catalog/feed.json: the models-only v1 document older binaries read.
 *
 * Former built-in entries stay in both feeds; their annotations say verified rather than
 * qualified. Models are the data files as written, in order.txt order.
 */
import { Data, Effect, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { type Annotation, annotationJson, type MemoryPeak, type Recipe } from "./annotations.ts"
import { primaryKey } from "./catalog.ts"
import { FEED_FORMAT, FEED_LEGACY_VERSION, FEED_SCHEMA_VERSION, feedChecksum } from "./feed.ts"
import { artifactSource, decodeStrict, type Spec } from "./spec.ts"

/** A data file or the measurements that would not read. */
export class FeedRenderError extends Data.TaggedError("FeedRenderError")<{ readonly message: string }> {}

type JsonObject = { readonly [k: string]: unknown }
const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v)

/** One checked-in memory measurement record (internal/memory/measurements.json), as Go reads it. */
interface FeedMeasurement {
  readonly kind: string
  readonly modelId: string
  readonly variant: string
  readonly shape: {
    readonly ctxTokens: number
    readonly slots: number
    readonly cacheTypeK: string
    readonly cacheTypeV: string
    readonly width: number
    readonly height: number
    readonly steps: number
    readonly frames: number
    readonly cpuOffload: boolean
    readonly diffusionFlashAttention: boolean
  }
  readonly backendAcceleratorBytes: number
  readonly hostBufferBytes: number
  readonly peakRssBytes: number
  readonly systemDeltaBytes: number | undefined
  readonly date: string
  readonly hardware: string
}

const s = (o: JsonObject, k: string) => (typeof o[k] === "string" ? o[k] : "")
const n = (o: JsonObject, k: string) => (typeof o[k] === "number" ? o[k] : 0)
const b = (o: JsonObject, k: string) => o[k] === true

const readMeasurement = (v: unknown): FeedMeasurement => {
  const o = isObject(v) ? v : {}
  const sh = isObject(o["shape"]) ? o["shape"] : {}
  const delta = o["systemDeltaBytes"]
  return {
    kind: s(o, "kind"),
    modelId: s(o, "modelId"),
    variant: s(o, "variant"),
    shape: {
      ctxTokens: n(sh, "ctxTokens"),
      slots: n(sh, "slots"),
      cacheTypeK: s(sh, "cacheTypeK"),
      cacheTypeV: s(sh, "cacheTypeV"),
      width: n(sh, "width"),
      height: n(sh, "height"),
      steps: n(sh, "steps"),
      frames: n(sh, "frames"),
      cpuOffload: b(sh, "cpuOffload"),
      diffusionFlashAttention: b(sh, "diffusionFlashAttention")
    },
    backendAcceleratorBytes: n(o, "backendAcceleratorBytes"),
    hostBufferBytes: n(o, "hostBufferBytes"),
    peakRssBytes: n(o, "peakRssBytes"),
    systemDeltaBytes: typeof delta === "number" ? delta : undefined,
    date: s(o, "date"),
    hardware: s(o, "hardware")
  }
}

const onOff = (x: boolean) => (x ? "on" : "off")

const launchShape = (m: FeedMeasurement): string => {
  const sh = m.shape
  switch (m.kind) {
    case "llm":
      return `ctx=${sh.ctxTokens};slots=${sh.slots};kv=${sh.cacheTypeK}/${sh.cacheTypeV}`
    case "stt":
      return "default"
    case "tts":
      return `ctx=${sh.ctxTokens}`
    case "image":
      return `${sh.width}x${sh.height};steps=${sh.steps};diffusion-fa=${onOff(sh.diffusionFlashAttention)}`
    case "video":
      return `${sh.width}x${sh.height};frames=${sh.frames};cpu-offload=${onOff(sh.cpuOffload)};diffusion-fa=${onOff(sh.diffusionFlashAttention)}`
  }
  return ""
}

const peak = (m: FeedMeasurement): MemoryPeak => {
  let peakBytes = Math.max(m.backendAcceleratorBytes + m.hostBufferBytes, m.peakRssBytes)
  if (m.systemDeltaBytes !== undefined) peakBytes = Math.max(peakBytes, m.systemDeltaBytes)
  return {
    variant: m.variant,
    launchShape: launchShape(m),
    peakBytes,
    backendAcceleratorBytes: m.backendAcceleratorBytes,
    hostBufferBytes: m.hostBufferBytes,
    peakRssBytes: m.peakRssBytes,
    ...(m.systemDeltaBytes !== undefined ? { systemDeltaBytes: m.systemDeltaBytes } : {}),
    measuredAt: m.date,
    hardware: m.hardware
  }
}

/** The install recipe of a multi-file entry whose every file is pinned (size and sha256). */
const recipeOf = (spec: Spec): Recipe | undefined => {
  if (spec.artifacts.length < 2) return undefined
  const files = []
  let totalBytes = 0
  for (const a of spec.artifacts) {
    if (a.sha256 === "" || a.expectedSizeBytes === 0) return undefined
    const src = artifactSource(a)
    files.push({
      repositoryUrl: src.repositoryUrl !== "" ? src.repositoryUrl : spec.source,
      revision: (src.revision !== "" ? src.revision : spec.repositoryRevision).toLowerCase(),
      path: a.sourcePath,
      sizeBytes: a.expectedSizeBytes,
      sha256: a.sha256.toLowerCase(),
      role: a.role
    })
    totalBytes += a.expectedSizeBytes
  }
  return { modelId: spec.modelId, files, totalBytes }
}

/**
 * One annotation per entry whose primary file lives on Hugging Face (TS buildFeedAnnotations).
 * status overrides the entry's own ("verified" for former entries); "" derives it.
 */
const feedAnnotations = (
  specs: ReadonlyArray<Spec>,
  measurements: ReadonlyArray<FeedMeasurement>,
  status: string
): Array<Annotation> =>
  specs.flatMap((spec) => {
    const key = primaryKey(spec)
    if (key === undefined) return []
    const recipe = recipeOf(spec)
    return [
      {
        repo: key.repo,
        revision: key.revision,
        file: key.file,
        modelId: spec.modelId,
        kind: spec.kind,
        status:
          status !== ""
            ? status
            : spec.qualificationState === "qualified" && !spec.videoCatalogOnly
              ? "qualified"
              : "verified",
        unsupportedCapabilities: [...spec.unsupportedCapabilities],
        memoryPeaks: measurements.filter((m) => m.modelId === spec.modelId).map(peak),
        ...(recipe !== undefined ? { recipe } : {})
      }
    ]
  })

/** The data files under dir (in its order.txt order), parsed as written and as specs. */
const readFeedData = (dir: string): Result.Result<{ models: Array<unknown>; specs: Array<Spec> }, FeedRenderError> => {
  const models: Array<unknown> = []
  const specs: Array<Spec> = []
  let order: string
  try {
    order = fs.readFileSync(join(dir, "order.txt"), "utf8")
  } catch (e) {
    return Result.fail(new FeedRenderError({ message: String(e) }))
  }
  for (const rel of order.split(/\s+/).filter((x) => x !== "")) {
    let v: unknown
    try {
      v = JSON.parse(fs.readFileSync(join(dir, rel), "utf8"))
    } catch (e) {
      return Result.fail(new FeedRenderError({ message: `${dir}/${rel}: ${String(e)}` }))
    }
    if (!isObject(v)) return Result.fail(new FeedRenderError({ message: `${dir}/${rel}: not an object` }))
    const decoded = decodeStrict(v)
    if (Result.isFailure(decoded)) {
      return Result.fail(new FeedRenderError({ message: `${dir}/${rel}: ${decoded.failure.message}` }))
    }
    models.push(v)
    specs.push(decoded.success)
  }
  return Result.succeed({ models, specs })
}

const render = (v: unknown) => JSON.stringify(v, null, 2) + "\n"

/**
 * catalog/feed.json (v1) and catalog/feed-v2.json from the catalog data directory
 * (internal/catalog/data) and the memory measurement records (the text of
 * internal/memory/measurements.json), each as JSON.stringify(feed, null, 2) plus a newline.
 */
export const renderFeeds = Effect.fn("catalog.renderFeeds")(function* (measurementsJson: string, dataDir: string) {
  const measured = yield* Effect.try({
    try: () => JSON.parse(measurementsJson) as unknown,
    catch: (e) => new FeedRenderError({ message: `measurements: ${String(e)}` })
  })
  if (!Array.isArray(measured)) return yield* new FeedRenderError({ message: "measurements: not an array" })
  const measurements = measured.map(readMeasurement)
  const current = yield* Effect.fromResult(readFeedData(dataDir))
  const former = yield* Effect.fromResult(readFeedData(join(dataDir, "former")))
  const models = [...current.models, ...former.models]
  const annotations = [
    ...feedAnnotations(current.specs, measurements, ""),
    ...feedAnnotations(former.specs, measurements, "verified")
  ].map(annotationJson)

  const legacy = {
    format: FEED_FORMAT,
    schemaVersion: FEED_LEGACY_VERSION,
    sha256: feedChecksum(FEED_LEGACY_VERSION, { models }),
    models
  }
  const body = { models, annotations }
  const v2 = {
    format: FEED_FORMAT,
    schemaVersion: FEED_SCHEMA_VERSION,
    minReaderVersion: FEED_SCHEMA_VERSION,
    sha256: feedChecksum(FEED_SCHEMA_VERSION, body),
    ...body
  }
  return { v1: render(legacy), v2: render(v2) }
})
