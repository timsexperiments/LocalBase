// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The checked-in calibration records (internal/memory/measurements.json, memory-measurements.ts),
 * read as Go reads them: a field a record leaves out is zero.
 */
import measurementsText from "../../../internal/memory/measurements.json" with { type: "text" }

/** One checked-in calibration record. */
export interface Measurement {
  readonly kind: string
  readonly modelId: string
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
  readonly systemDeltaBytes: number
}

// Bun imports the file `with { type: "text" }` as its text; TypeScript types a .json import as its data.
const RAW: unknown = measurementsText

type Json = { readonly [k: string]: unknown }
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)
const str = (o: Json, k: string): string => (typeof o[k] === "string" ? (o[k] as string) : "")
const num = (o: Json, k: string): number => (typeof o[k] === "number" ? (o[k] as number) : 0)
const flag = (o: Json, k: string): boolean => o[k] === true

const read = (v: unknown): Measurement => {
  const o = isObject(v) ? v : {}
  const s = isObject(o["shape"]) ? o["shape"] : {}
  return {
    kind: str(o, "kind"),
    modelId: str(o, "modelId"),
    shape: {
      ctxTokens: num(s, "ctxTokens"),
      slots: num(s, "slots"),
      cacheTypeK: str(s, "cacheTypeK"),
      cacheTypeV: str(s, "cacheTypeV"),
      width: num(s, "width"),
      height: num(s, "height"),
      steps: num(s, "steps"),
      frames: num(s, "frames"),
      cpuOffload: flag(s, "cpuOffload"),
      diffusionFlashAttention: flag(s, "diffusionFlashAttention")
    },
    backendAcceleratorBytes: num(o, "backendAcceleratorBytes"),
    hostBufferBytes: num(o, "hostBufferBytes"),
    peakRssBytes: num(o, "peakRssBytes"),
    systemDeltaBytes: num(o, "systemDeltaBytes")
  }
}

const TEXT: string = typeof RAW === "string" ? RAW : JSON.stringify(RAW)

/** Every checked-in record, in source order. */
export const MEASUREMENTS: ReadonlyArray<Measurement> = (() => {
  const parsed: unknown = JSON.parse(TEXT)
  if (!Array.isArray(parsed)) throw new Error("measurements.json: not an array") // a defect in the shipped data
  return parsed.map(read)
})()

/** The text of measurements.json, which the catalog feed generator reads for the feed's memory peaks. */
export const measurementsJson = (): string => TEXT

/** The first record of this kind for the model, as TS finds it. */
export const byModel = (kind: string, id: string): Measurement | undefined =>
  MEASUREMENTS.find((m) => m.kind === kind && m.modelId === id)
