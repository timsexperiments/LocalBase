// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A model resolved through this device's backend selection (internal/runtime/target.go): the
 * backend that runs it, the variant and where its files are.
 */
import type { Effect } from "effect"
import { statSync } from "node:fs"
import { extname, join } from "node:path"
import type { Definition } from "../backends/definition.ts"
import { GIB, type Demand } from "../memory/estimate.ts"
import { hasTask, type Model, ROLE_PROJECTOR, ROLE_VOICE, ROLE_WEIGHTS, type Variant } from "../models/model.ts"
import { failure, type RuntimeError, type RuntimeFailure } from "./errors.ts"

export interface Target {
  readonly modelId: string
  readonly model: Model | undefined
  variant: Variant | undefined
  readonly backend: Definition
  /** directory holding the variant's files */
  readonly dir: string
  /** The person chose this backend (or imported the model): startup errors are that backend's own. */
  readonly manual: boolean
  readonly imported: boolean
}

/**
 * Resolves a model for launch. It fails with ModelNotFoundError for an unknown id and a LaunchError
 * when the selection cannot launch. install is for a launch alone: it lets the gate fetch files the
 * selected variant is missing. A question about a model leaves it unset and downloads nothing: it
 * gets the target together with a NotInstalledError instead (`missing`).
 */
export type Gate = (modelId: string, install: boolean) => Effect.Effect<GateAnswer, RuntimeFailure>

/** A gate's answer: the target, and for a question, the NotInstalledError a launch would meet. */
export interface GateAnswer {
  /** undefined: no selection applies (Go's nil target): the managed llama-server runs it. */
  readonly target: Target | undefined
  readonly missing?: RuntimeFailure | undefined
}

/** The task a modality's models serve. */
export const taskOf = (modality: string): string =>
  ({ stt: "transcription", tts: "speech", image: "image", video: "video" })[modality] ?? ""

const artifacts = (t: Target) => t.variant?.artifacts ?? []

/** The variant's first weights file (shard 1 of a split set). */
export const weights = (t: Target): string | RuntimeError => {
  let first = ""
  for (const a of artifacts(t)) {
    if (a.role === ROLE_WEIGHTS && (first === "" || a.filename < first)) first = a.filename
  }
  return first === "" ? failure("the variant has no weights file") : first
}

/** The projector's file name, or "". */
export const projectorFile = (t: Target): string => artifacts(t).find((a) => a.role === ROLE_PROJECTOR)?.filename ?? ""

/** The first file of a role, as a path, or "". */
export const artifactPath = (t: Target, role: string): string => {
  const a = artifacts(t).find((x) => x.role === role)
  return a === undefined ? "" : join(t.dir, a.filename)
}

/** The model's LLM task: embeddings, decision, chat, or "". */
export const targetTask = (t: Target): string => {
  if (t.model === undefined) return ""
  return ["embeddings", "decision", "chat"].find((task) => hasTask(t.model!, task)) ?? ""
}

/**
 * The size of the variant's weights: each file's own size, or its pinned size while it isn't here.
 */
export const weightsBytes = (t: Target): number => {
  let n = 0
  for (const a of artifacts(t)) {
    if (a.role !== ROLE_WEIGHTS) continue
    try {
      n += statSync(join(t.dir, a.filename)).size
    } catch {
      n += a.sizeBytes
    }
  }
  return n
}

/** The variant's first voice file (absolute path), or "". */
export const defaultVoice = (t: Target): string => artifactPath(t, ROLE_VOICE)

/**
 * A request voice as a file name CrispASR resolves in the model directory: a voice artifact named
 * after it, or "".
 */
export const voiceFile = (t: Target, voice: string): string => {
  for (const a of artifacts(t)) {
    if (a.role !== ROLE_VOICE) continue
    const base = a.filename.slice(0, a.filename.length - extname(a.filename).length)
    if (base === voice || base.endsWith(`-${voice}`) || base.endsWith(`_${voice}`)) return a.filename
  }
  return ""
}

/** The variant's voice names. */
export const voiceNames = (t: Target): Array<string> => {
  const out: Array<string> = []
  for (const a of artifacts(t)) {
    if (a.role !== ROLE_VOICE) continue
    let base = a.filename.slice(0, a.filename.length - extname(a.filename).length)
    const i = base.lastIndexOf("voice-")
    if (i >= 0) base = base.slice(i + "voice-".length)
    out.push(base)
  }
  return out
}

/** Go's GOARCH as the backends name it. */
export const ARCH: string = ({ x64: "x64", arm64: "arm64" } as Record<string, string>)[process.arch] ?? ""

/** A platform entry for this OS and architecture. The backend reports a missing device itself. */
export const runsHere = (d: Definition): boolean =>
  d.platforms.some((p) => (p.os === process.platform || p.os === "*") && (p.arch === ARCH || p.arch === "*"))

/** Whether every platform of the backend is a CPU build. */
export const cpuOnlyBackend = (d: Definition): boolean => {
  const accelerators = new Set(d.platforms.map((p) => p.accelerator))
  return accelerators.size === 1 && accelerators.has("cpu")
}

/** The definition's accelerator on this OS ("" for a CPU build). */
export const gpuAccelerator = (t: Target): string =>
  t.backend.platforms.find((p) => (p.os === process.platform || p.os === "*") && p.accelerator !== "cpu")
    ?.accelerator ?? ""

/** A custom backend's declared memory rule: weights × factor + overhead. */
export const declaredDemand = (weightBytes: number, d: Definition): Demand => {
  const mem = d.launch?.memory
  const b = Math.trunc(weightBytes * (mem?.weightsFactor ?? 0)) + Math.trunc((mem?.overheadGb ?? 0) * GIB)
  return { unifiedBytes: b, hostBytes: b, acceleratorBytes: b, confidence: "declared" }
}

/** Go's strings.NewReplacer for a launch's argument templates (left to right, first match). */
export const replaceTemplates = (arg: string, values: Readonly<Record<string, string>>): string => {
  const keys = Object.keys(values)
  let out = ""
  let i = 0
  outer: while (i < arg.length) {
    for (const k of keys) {
      if (arg.startsWith(k, i)) {
        out += values[k]
        i += k.length
        continue outer
      }
    }
    out += arg[i]
    i++
  }
  return out
}

/** Go's GOARCH, for messages that name this platform as Go does (darwin/arm64, linux/amd64). */
export const goArch = (): string =>
  (({ x64: "amd64", arm64: "arm64" }) as Record<string, string>)[process.arch] ?? process.arch
