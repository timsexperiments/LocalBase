// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/gguf/tensors_test.go, plus the file readers the rest of the app uses.
import { afterAll, describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  GgufError,
  metadataPath,
  pathError,
  readCapabilityHeader,
  readCapabilityHeaderSync,
  readGeometrySync,
  readHeader,
  readHeaderSync,
  readTensorTable,
  readTensorTableSync
} from "../../src/gguf/gguf.ts"
import { newGGUF, u32, u64 } from "./builder.ts"

const dir = mkdtempSync(join(tmpdir(), "lb-gguf-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe("tensor table", () => {
  // ReadTensorTable reads names, shapes and types after the key block.
  test("reads the tensor table", async () => {
    const g = newGGUF(2, 1).str("general.architecture").put(u32(8)).str("gpt-oss")
    for (const x of [
      { name: "blk.0.ffn_down_exps.weight", dims: [2880, 2880, 32], typ: 39 },
      { name: "output_norm.weight", dims: [2880], typ: 0 }
    ]) {
      g.str(x.name).put(u32(x.dims.length))
      for (const d of x.dims) g.put(u64(d))
      g.put(u32(x.typ), u64(0))
    }
    const path = join(dir, "m.gguf")
    writeFileSync(path, g.bytes(), { mode: 0o600 })
    const got = readTensorTableSync(path)
    if (got instanceof GgufError) throw got
    expect(got.length).toBe(2)
    expect(got[0]!.name).toBe("blk.0.ffn_down_exps.weight")
    expect(got[0]!.type).toBe(39)
    expect(got[0]!.dims.length).toBe(3)
    expect(got[1]!.dims[0]).toBe(2880)
    const keys = readHeaderSync(path, () => true)
    if (keys instanceof GgufError) throw keys
    expect(keys.get("general.architecture")).toBe("gpt-oss")

    expect((await Effect.runPromise(readTensorTable(path))).length).toBe(2)
    expect((await Effect.runPromise(readHeader(path, () => true))).get("general.architecture")).toBe("gpt-oss")
  })

  test("a missing file fails with Go's open error", async () => {
    const path = join(dir, "absent.gguf")
    const r = readHeaderSync(path, () => true)
    expect(r instanceof GgufError && r.message).toBe(`open ${path}: no such file or directory`)
    const exit = await Effect.runPromiseExit(readTensorTable(path))
    expect(Exit.isFailure(exit)).toBe(true)
  })

  test("errno text is Go's, not Bun's", () => {
    const long = join(dir, "x".repeat(300) + ".gguf")
    const r = readHeaderSync(long, () => true)
    expect(r instanceof GgufError && r.message).toBe(`open ${long}: file name too long`)
    const err = (code: string) => Object.assign(new Error(`${code}: bun text`), { code })
    expect(pathError("stat", "/m", err("ENOSPC")).message).toBe("stat /m: no space left on device")
    expect(pathError("read", "/m", err("ENXIO")).message).toBe(
      `read /m: ${process.platform === "darwin" ? "device not configured" : "no such device or address"}`
    )
  })

  test("a file that is not GGUF", () => {
    const path = join(dir, "text.gguf")
    writeFileSync(path, "hello world, not a model")
    const r = readHeaderSync(path, () => true)
    expect(r instanceof GgufError && r.message).toBe("not a GGUF file")
  })

  test("a truncated header reports EOF", () => {
    const path = join(dir, "short.gguf")
    writeFileSync(path, newGGUF(0, 2).str("general.architecture").put(u32(8)).bytes())
    const r = readHeaderSync(path, () => true)
    expect(r instanceof GgufError && r.message).toBe("EOF")
  })
})

describe("metadata path", () => {
  test("maps any shard to shard 00001", () => {
    expect(metadataPath("/m/qwen-00003-of-00004.gguf")).toBe("/m/qwen-00001-of-00004.gguf")
    expect(metadataPath("qwen-00002-of-00002.gguf")).toBe("qwen-00001-of-00002.gguf")
    expect(metadataPath("/m/qwen.gguf")).toBe("/m/qwen.gguf")
  })
})

describe("geometry and capabilities from a file", () => {
  const path = join(dir, "model-00002-of-00002.gguf")
  const first = join(dir, "model-00001-of-00002.gguf")
  const g = newGGUF(0, 10)
    .str("general.architecture")
    .put(u32(8))
    .str("gpt-oss")
    .str("gpt-oss.block_count")
    .put(u32(4), u32(24))
    .str("gpt-oss.context_length")
    .put(u32(4), u32(131072))
    .str("gpt-oss.attention.head_count")
    .put(u32(4), u32(64))
    .str("gpt-oss.attention.head_count_kv")
    .put(u32(4), u32(8))
    .str("gpt-oss.attention.key_length")
    .put(u32(4), u32(64))
    .str("gpt-oss.attention.value_length")
    .put(u32(4), u32(64))
    .str("gpt-oss.attention.sliding_window")
    .put(u32(4), u32(128))
    .str("tokenizer.chat_template.tool_use")
    .put(u32(8))
    .str("B")
    .str("tokenizer.chat_template")
    .put(u32(8))
    .str("A")
  writeFileSync(first, g.bytes())
  writeFileSync(path, newGGUF(0, 0).bytes())

  test("geometry reads shard 00001", () => {
    const geo = readGeometrySync(path)
    expect(geo).toMatchObject({
      architecture: "gpt-oss",
      blockCount: 24,
      fullKVHeads: 96,
      swaKVHeads: 96,
      slidingWindow: 128,
      keyLength: 64,
      valueLength: 64,
      q8Compatible: true,
      contextLength: 131072
    })
    expect(readGeometrySync(join(dir, "absent.gguf"))).toBeUndefined()
  })

  test("capabilities join the templates in key order", async () => {
    const h = readCapabilityHeaderSync(path)
    expect(h).toEqual({
      architecture: "gpt-oss",
      contextLength: 131072,
      poolingType: undefined,
      expertCount: 0,
      chatTemplate: "A\nB",
      decisionType: "",
      hasVisionEncoder: false,
      hasAudioEncoder: false
    })
    expect(await Effect.runPromise(readCapabilityHeader(join(dir, "absent.gguf")))).toBeUndefined()
  })
})
