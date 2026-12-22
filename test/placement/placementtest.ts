// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Models as placement sees them, without weights, and the devices they are placed on. */
import * as fs from "node:fs"
import { join } from "node:path"
import { geometryFromMetadata } from "../../src/gguf/gguf.ts"
import {
  CPU_ONLY,
  type Device,
  DISCRETE,
  type Model,
  type Plan,
  type Request,
  resolve,
  type Tensor,
  tensorBytes
} from "../../src/placement/placement.ts"
import { newGGUF } from "../gguf/builder.ts"

export const MIB = 2 ** 20
export const GIB = 2 ** 30
export const TESTDATA = join(import.meta.dir, "testdata")

const F32 = 0
const Q5_0 = 6
const Q8_0 = 8
const Q4_K = 12
const MXFP4 = 39

/** One GPT-OSS-20B block: tensor, dimensions, GGML type. */
const BLOCK: ReadonlyArray<[string, Array<number>, number]> = [
  ["attn_k.bias", [512], F32],
  ["attn_k.weight", [2880, 512], Q5_0],
  ["attn_norm.weight", [2880], F32],
  ["attn_output.bias", [2880], F32],
  ["attn_output.weight", [4096, 2880], Q4_K],
  ["attn_q.bias", [4096], F32],
  ["attn_q.weight", [2880, 4096], Q5_0],
  ["attn_sinks.weight", [64], F32],
  ["attn_v.bias", [512], F32],
  ["attn_v.weight", [2880, 512], Q5_0],
  ["ffn_down_exps.bias", [2880, 32], F32],
  ["ffn_down_exps.weight", [2880, 2880, 32], MXFP4],
  ["ffn_gate_exps.bias", [2880, 32], F32],
  ["ffn_gate_exps.weight", [2880, 2880, 32], MXFP4],
  ["ffn_gate_inp.bias", [32], F32],
  ["ffn_gate_inp.weight", [2880, 32], F32],
  ["ffn_up_exps.bias", [2880, 32], F32],
  ["ffn_up_exps.weight", [2880, 2880, 32], MXFP4],
  ["post_attention_norm.weight", [2880], F32]
]
const Q8_VALUE_LAYERS = new Set([0, 1, 2, 5, 8, 11, 14, 17, 20, 21, 22, 23])

/** GPT-OSS-20B Q4_K_M: its header's tensor table and metadata. */
export const gptoss = () => {
  const tensors: Array<Tensor> = [
    { name: "output.weight", dims: [2880, 201088], type: Q8_0 },
    { name: "output_norm.weight", dims: [2880], type: F32 },
    { name: "token_embd.weight", dims: [2880, 201088], type: Q5_0 }
  ]
  for (let i = 0; i < 24; i++) {
    for (const [name, dims, type] of BLOCK) {
      const q8 = name === "attn_v.weight" && Q8_VALUE_LAYERS.has(i)
      tensors.push({ name: `blk.${i}.${name}`, dims, type: q8 ? Q8_0 : type })
    }
  }
  const { metadata } = JSON.parse(fs.readFileSync(join(TESTDATA, "gptoss20b-metadata.json"), "utf8"))
  return {
    model: { artifactBytes: 11_624_759_488, layers: 24, tensors } satisfies Model,
    geometry: geometryFromMetadata(new Map(Object.entries(metadata)))!
  }
}

/** Layers of one F32 tensor of perLayer bytes, and 50 MiB each of output and embeddings. */
export const denseModel = (layers = 10, perLayer = 100 * MIB, ...extra: ReadonlyArray<Tensor>): Model => {
  const f32 = (name: string, bytes: number): Tensor => ({ name, dims: [bytes / 4], type: F32 })
  const tensors = [
    ...Array.from({ length: layers }, (_, i) => f32(`blk.${i}.attn_q.weight`, perLayer)),
    ...[f32("output.weight", 50 * MIB), f32("token_embd.weight", 50 * MIB), ...extra]
  ]
  return { tensors, layers, artifactBytes: tensors.reduce((sum, t) => sum + tensorBytes(t)[0], 0) }
}

/** A computer with one GPU of freeVram bytes. */
export const gpu = (freeVram: number, over: Partial<Device> = {}): Device => ({
  ...{ platform: DISCRETE, freeVram, hostAvailable: 64 * GIB, cpuMoe: true, gpuLayers: true },
  ...over
})

export const cpuOnly = (over: Partial<Device> = {}): Device => ({
  ...{ platform: CPU_ONLY, hostAvailable: 64 * GIB },
  ...over
})

/** The plan for the model, whose KV cache takes kv bytes; the test fails with the refusal. */
export const planOf = (m: Model, kv: number, device: Device, request: Request): Plan => {
  const plan = resolve(m, kv, device, request)
  if (plan instanceof Error) throw plan
  return plan
}

/** Replaces path with a GGUF of a 2-layer MoE model, 1 GiB of experts a layer, that claims size bytes and uses none. */
export const writeMoEGGUF = (path: string, size: number): void => {
  const g = newGGUF(5, 8).kv("general.architecture", "gpt-oss")
  for (const [key, value] of [
    ["block_count", 2],
    ["context_length", 131072],
    ["embedding_length", 2880],
    ["attention.head_count", 64],
    ["attention.head_count_kv", 8],
    ["attention.key_length", 64],
    ["attention.value_length", 64]
  ] as const) {
    g.kv(`gpt-oss.${key}`, value)
  }
  for (const layer of [0, 1]) g.tensor(`blk.${layer}.ffn_down_exps.weight`, [8192, 8192, 4])
  for (const layer of [0, 1]) g.tensor(`blk.${layer}.attn_q.weight`, [4096, 1024])
  fs.writeFileSync(path, g.tensor("output.weight", [4096, 1024]).bytes(), { mode: 0o600 })
  fs.truncateSync(path, size)
}
