// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Shared fixtures of the placement tests. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { geometryFromMetadata, type Geometry } from "../../src/gguf/gguf.ts"
import { PlacementError, tensorBytes, type Model, type Plan, type Tensor } from "../../src/placement/placement.ts"

export const MIB = 2 ** 20
export const GIB = 2 ** 30
export const TESTDATA = join(import.meta.dir, "testdata")

/** One GPT-OSS-20B block: [tensor, dimensions, GGML type]. */
const BLOCK: ReadonlyArray<[string, Array<number>, number]> = [
  ["attn_k.bias", [512], 0],
  ["attn_k.weight", [2880, 512], 6],
  ["attn_norm.weight", [2880], 0],
  ["attn_output.bias", [2880], 0],
  ["attn_output.weight", [4096, 2880], 12],
  ["attn_q.bias", [4096], 0],
  ["attn_q.weight", [2880, 4096], 6],
  ["attn_sinks.weight", [64], 0],
  ["attn_v.bias", [512], 0],
  ["attn_v.weight", [2880, 512], 6],
  ["ffn_down_exps.bias", [2880, 32], 0],
  ["ffn_down_exps.weight", [2880, 2880, 32], 39],
  ["ffn_gate_exps.bias", [2880, 32], 0],
  ["ffn_gate_exps.weight", [2880, 2880, 32], 39],
  ["ffn_gate_inp.bias", [32], 0],
  ["ffn_gate_inp.weight", [2880, 32], 0],
  ["ffn_up_exps.bias", [2880, 32], 0],
  ["ffn_up_exps.weight", [2880, 2880, 32], 39],
  ["post_attention_norm.weight", [2880], 0]
]

/** The layers whose value projection is Q8_0 (type 8) rather than the block's type. */
const Q8_VALUE_LAYERS = new Set([0, 1, 2, 5, 8, 11, 14, 17, 20, 21, 22, 23])

/** The tensor table of the GPT-OSS-20B Q4_K_M header. */
const gptossTensors = (): Array<Tensor> => {
  const tensors: Array<Tensor> = [
    { name: "output.weight", dims: [2880, 201088], type: 8 },
    { name: "output_norm.weight", dims: [2880], type: 0 },
    { name: "token_embd.weight", dims: [2880, 201088], type: 6 }
  ]
  for (let i = 0; i < 24; i++) {
    for (const [name, dims, type] of BLOCK) {
      const q8 = name === "attn_v.weight" && Q8_VALUE_LAYERS.has(i)
      tensors.push({ name: blk(i, name), dims, type: q8 ? 8 : type })
    }
  }
  return tensors
}

/** GPT-OSS-20B as placement sees it: the tensor table and architecture metadata, no weights. */
export const loadGptoss = (): { model: Model; geometry: Geometry } => {
  const model: Model = {
    artifactBytes: 11624759488,
    layers: 24,
    tensors: gptossTensors()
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
