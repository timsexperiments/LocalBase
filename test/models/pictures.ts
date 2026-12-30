// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Files with the headers of picture models, and no weights. */
import { newGGUF, u32, u64 } from "../gguf/builder.ts"

type Shapes = Readonly<Record<string, ReadonlyArray<number>>>

const unet = (textWidth: number): Shapes => ({
  "cond_stage_model.transformer.text_model.embeddings.token_embedding.weight": [49408, 768],
  "model.diffusion_model.input_blocks.1.1.transformer_blocks.0.attn1.to_k.weight": [320, 320],
  "model.diffusion_model.input_blocks.1.1.transformer_blocks.0.attn2.to_k.weight": [320, textWidth]
})
const doubleBlock: Shapes = { "double_blocks.0.img_attn.proj.weight": [3072, 3072] }

/** Tensors of a real file of each architecture, by their names and shapes in PyTorch's order. */
export const PICTURES = {
  sd1: unet(768),
  sd2: unet(1024),
  sdxl: unet(2048),
  refiner: unet(1280),
  sd3: { "model.diffusion_model.joint_blocks.0.context_block.attn.qkv.weight": [4608, 1536] },
  flux1: doubleBlock,
  chroma: { ...doubleBlock, "distilled_guidance_layer.in_proj.weight": [5120, 64] },
  flux2: { ...doubleBlock, "double_stream_modulation_img.lin.weight": [18432, 3072] },
  "z-image": { "cap_embedder.0.weight": [2560] }
} as const satisfies Record<string, Shapes>

export const safetensorsHeader = (tensors: Shapes): Uint8Array => {
  const entries = Object.entries(tensors).map(([k, shape]) => [k, { dtype: "F16", shape, data_offsets: [0, 0] }])
  const header = Buffer.from(JSON.stringify({ __metadata__: { format: "pt" }, ...Object.fromEntries(entries) }))
  const length = Buffer.alloc(8)
  length.writeBigUInt64LE(BigInt(header.length))
  return Buffer.concat([length, header])
}

export const ggufHeader = (tensors: Shapes, architecture = ""): Uint8Array => {
  const entries = Object.entries(tensors)
  const b = newGGUF(entries.length, architecture === "" ? 0 : 1)
  if (architecture !== "") b.str("general.architecture").put(u32(8)).str(architecture)
  for (const [name, shape] of entries) {
    b.str(name).put(u32(shape.length), ...[...shape].reverse().map((n) => u64(n)), u32(1), u64(0))
  }
  return b.bytes()
}
