// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Shared fixtures of the placement tests (placement_test.go, check_test.go). */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { geometryFromMetadata, type Geometry } from "../../src/gguf/gguf.ts"
import { PlacementError, tensorBytes, type Model, type Plan, type Tensor } from "../../src/placement/placement.ts"
import { REPO } from "../fixture.ts"

export const MIB = 2 ** 20
export const GIB = 2 ** 30
export const TESTDATA = join(REPO, "internal/placement/testdata")

/**
 * The GPT-OSS-20B fixtures: the header-derived evidence of the GPU test host
 * qualification, the tensor table and the architecture metadata, no weights.
 */
export const loadGptoss = (): { model: Model; geometry: Geometry } => {
  const tf = JSON.parse(readFileSync(join(TESTDATA, "gptoss20b-tensors.json"), "utf8")) as {
    tensors: Array<{ name: string; dimensions: Array<number>; type: number }>
  }
  const model: Model = {
    artifactBytes: 11624759488,
    layers: 24,
    tensors: tf.tensors.map((x) => ({ name: x.name, dims: x.dimensions, type: x.type }))
  }
  const mf = JSON.parse(readFileSync(join(TESTDATA, "gptoss20b-metadata.json"), "utf8")) as {
    metadata: Record<string, unknown>
  }
  const geometry = geometryFromMetadata(new Map(Object.entries(mf.metadata)))
  if (geometry === undefined) throw new Error("no geometry in the GPT-OSS metadata")
  return { model, geometry }
}

const blk = (i: number, s: string) => `blk.${i}.${s}`

/** Layers of perLayer bytes (one F32 tensor each), an output of 50 MiB and embeddings of 50 MiB. */
export const denseModel = (layers: number, perLayer: number): Model => {
  const tensors: Array<Tensor> = []
  for (let i = 0; i < layers; i++) tensors.push({ name: blk(i, "attn_q.weight"), dims: [perLayer / 4], type: 0 })
  tensors.push(
    { name: "output.weight", dims: [(50 * MIB) / 4], type: 0 },
    { name: "token_embd.weight", dims: [(50 * MIB) / 4], type: 0 }
  )
  const artifactBytes = tensors.reduce((sum, t) => sum + tensorBytes(t)[0], 0)
  return { tensors, layers, artifactBytes }
}

/** The plan, or the test fails with the refusal. */
export const ok = (r: Plan | PlacementError): Plan => {
  if (r instanceof PlacementError) throw new Error(`${r.code}: ${r.message}`)
  return r
}

export const isCode = (r: unknown, code: string) => r instanceof PlacementError && r.code === code
