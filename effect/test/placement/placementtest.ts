// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Synthetic GGUF headers for placement tests (internal/placement/placementtest).
 */
import { truncateSync, writeFileSync } from "node:fs"
import { GgufBuilder, u32, u64 } from "../gguf/builder.ts"

/**
 * Replaces path with a GGUF header for a 2-layer MoE model (1 GiB of F32
 * experts per layer), sparse-extended to size. No weights.
 */
export const writeMoEGGUF = (path: string, size: number): void => {
  const tensors = [
    { name: "blk.0.ffn_down_exps.weight", dims: [8192, 8192, 4] },
    { name: "blk.1.ffn_down_exps.weight", dims: [8192, 8192, 4] },
    { name: "blk.0.attn_q.weight", dims: [4096, 1024] },
    { name: "blk.1.attn_q.weight", dims: [4096, 1024] },
    { name: "output.weight", dims: [4096, 1024] }
  ]
  const b = new GgufBuilder().put(u32(0x46554747), u32(3), u64(tensors.length), u64(8))
  const num = (k: string, v: number) => b.str(k).put(u32(4), u32(v))
  b.str("general.architecture").put(u32(8)).str("gpt-oss")
  num("gpt-oss.block_count", 2)
  num("gpt-oss.context_length", 131072)
  num("gpt-oss.embedding_length", 2880)
  num("gpt-oss.attention.head_count", 64)
  num("gpt-oss.attention.head_count_kv", 8)
  num("gpt-oss.attention.key_length", 64)
  num("gpt-oss.attention.value_length", 64)
  for (const t of tensors) {
    b.str(t.name).put(u32(t.dims.length))
    for (const d of t.dims) b.put(u64(d))
    b.put(u32(0), u64(0))
  }
  writeFileSync(path, b.bytes(), { mode: 0o600 })
  truncateSync(path, size)
}
