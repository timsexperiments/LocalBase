// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a model's own files say, and which files are refused for what they are or claim. */
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import {
  inspectFileSync,
  inspectVariantSync,
  MAX_SPLIT_COUNT,
  MAX_VARIANT_ARTIFACTS,
  sidecarArchitecture
} from "../../src/models/inspect.ts"
import {
  artifact,
  of,
  ROLE_PROJECTOR,
  ROLE_WEIGHTS,
  type Source,
  source,
  SOURCE_PINNED,
  variant
} from "../../src/models/model.ts"
import { type KV, newGGUF, u32, u64, writeGGUF } from "../gguf/builder.ts"
import { MAX_SAFETENSORS_HEADER } from "../../src/models/safetensors.ts"
import { tempDir } from "../tempDirs.ts"

const weights = (filename: string, from: Partial<Source> = {}) =>
  artifact({ filename, role: ROLE_WEIGHTS, required: true, source: source(from) })
const variantOf = (...names: ReadonlyArray<string>) =>
  variant({ id: "v", artifacts: names.map((name) => weights(name)) })

type Header = Readonly<Record<string, KV>>

/** A directory of GGUF files with these headers. */
const splits = (files: Readonly<Record<string, Header>>) => {
  const dir = tempDir()
  for (const [name, header] of Object.entries(files)) writeGGUF(join(dir, name), header)
  return dir
}

const implausible = (count: string) => `the header's split.count (${count}) is not a plausible number of parts`

test.each<[string, string, Header, string]>([
  ["a huge count", "m-00001-of-00002.gguf", { "split.count": { u64: 10 ** 12 } }, implausible("1e+12")],
  ["a huge count for one part", "m-00001-of-00001.gguf", { "split.count": { u64: 10 ** 12 } }, implausible("1e+12")],
  ["one part too many", "m.gguf", { "split.count": MAX_SPLIT_COUNT + 1 }, implausible(`${MAX_SPLIT_COUNT + 1}`)],
  ["a count that is no number", "m.gguf", { "split.count": "many" }, implausible("many")],
  ["a count no number can hold", "m.gguf", { "split.count": { u64: 1n << 62n } }, "split.count"],
  [
    "a count its name contradicts",
    "m-00001-of-00002.gguf",
    { "split.count": 3 },
    "the header says it is one of 3 parts, the file name says 2"
  ],
  ["a place past the last", "m-00001-of-00002.gguf", { "split.count": 2, "split.no": 2 }, "split.no"],
  [
    "a place its name contradicts",
    "m-00001-of-00002.gguf",
    { "split.count": 2, "split.no": 1 },
    "the header's split.no (1) does not fit part 1 of 2"
  ],
  [
    "a name of too many parts",
    "m-00001-of-99999.gguf",
    {},
    "the file name says it is one of 99999 parts, more than any real split set"
  ]
])("a file that claims %s is refused and adds no parts", (_, name, header, problem) => {
  const dir = splits({ [name]: header })
  const file = inspectFileSync(join(dir, name))
  expect(file).toMatchObject({ refused: true, splitCount: 0 })
  expect(file.problem).toContain(problem)
  const { variant: v, problems } = inspectVariantSync(variantOf(name), dir)
  expect([v.artifacts.length, problems.length]).toEqual([1, 1])
})

test.each<[string, Record<string, Header>, number, Array<string>]>([
  [
    "by its headers",
    {
      "m-00001-of-00003.gguf": { "split.count": 3, "split.no": 0 },
      "m-00002-of-00003.gguf": { "split.count": 3, "split.no": 1 }
    },
    3,
    ["m-00003-of-00003.gguf"]
  ],
  ["by its name alone", { "m-00001-of-00002.gguf": {} }, 2, ["m-00002-of-00002.gguf"]]
])("a split set is completed %s", (_, files, parts, missing) => {
  const inspected = inspectVariantSync(variantOf(Object.keys(files)[0]!), splits(files))
  expect(inspected.variant.artifacts.length).toBe(parts)
  expect(inspected.missing).toEqual(missing)
})

test("the largest split set a file may claim is listed whole", () => {
  const name = `m-00001-of-0${MAX_SPLIT_COUNT}.gguf`
  const { missing } = inspectVariantSync(variantOf(name), splits({ [name]: { "split.count": MAX_SPLIT_COUNT } }))
  expect(missing.length).toBe(MAX_SPLIT_COUNT - 1)
})

test("an added part keeps its source's place, without its URL", () => {
  const from = { kind: "huggingface", repo: "o/r", revision: "abc", authProfile: "hf" }
  const first = "m-00001-of-00002.gguf"
  const listed = variant({
    id: "v",
    artifacts: [weights(first, { ...from, path: `q/${first}`, url: "https://x" })]
  })
  const second = "m-00002-of-00002.gguf"
  expect(inspectVariantSync(listed, splits({ [first]: { "split.count": 2 } })).variant.artifacts[1]).toEqual(
    weights(second, { ...from, path: `q/${second}`, url: "" })
  )
})

test("a sidecar names the architecture, and is read only up to a limit", () => {
  const dir = tempDir()
  const config = join(dir, "config.json")
  fs.writeFileSync(config, "")
  fs.truncateSync(config, 256 * 2 ** 20)
  const before = process.memoryUsage().rss
  expect(sidecarArchitecture(dir)).toBe("")
  expect(process.memoryUsage().rss - before).toBeLessThan(64 * 2 ** 20)
  fs.writeFileSync(config, "null")
  fs.writeFileSync(join(dir, "model_index.json"), `{"_class_name":"FluxPipeline"}`)
  expect(sidecarArchitecture(dir)).toBe("FluxPipeline")
  fs.writeFileSync(config, `{"model_type":"llama"}`)
  expect(sidecarArchitecture(dir)).toBe("llama")
})

const bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0))

const inspectBytes = (name: string, body: Uint8Array | string) => {
  const path = join(tempDir(), name)
  fs.writeFileSync(path, body)
  return inspectFileSync(path)
}

const safetensorsOf = (header: string, dataBytes: number) =>
  Buffer.concat([
    new Uint8Array(new BigUint64Array([BigInt(header.length)]).buffer),
    bytes(header),
    Buffer.alloc(dataBytes)
  ])

const tensorsAt = (...offsets: ReadonlyArray<readonly [number, number]>) =>
  JSON.stringify(Object.fromEntries(offsets.map((at, i) => [i, { dtype: "U8", shape: [1], data_offsets: at }])))

test.each([
  ["larger than any real model's", `{${" ".repeat(MAX_SAFETENSORS_HEADER)}}`],
  ["over each other", tensorsAt([4, 8], [0, 5])],
  ["over each other", tensorsAt([0, 8], [2, 3])],
  ["outside the file", tensorsAt([0, 9])],
  ["outside the file", tensorsAt([-1, 4])],
  ["outside the file", tensorsAt([4, 0])]
])("a safetensors header that is or lists tensors %s is refused", (problem, header) => {
  const file = inspectBytes("model.safetensors", safetensorsOf(header, 8))
  expect(file).toMatchObject({ refused: true, problem: expect.stringContaining(problem) })
})

describe("pickles", () => {
  const u16 = (...values: ReadonlyArray<number>) => new Uint8Array(new Uint16Array(values).buffer)
  const u32s = (...values: ReadonlyArray<number>) => new Uint8Array(new Uint32Array(values).buffer)

  /** A ZIP of stored entries, each holding "bytes". `claim` changes what the directory says of them. */
  const zipOf = (...names: ReadonlyArray<string>): Uint8Array => zipClaiming(names, {})
  const zipClaiming = (
    names: ReadonlyArray<string>,
    claim: { readonly packedBytes?: number; readonly offset?: number; readonly commentBytes?: number }
  ): Uint8Array => {
    const body = bytes("bytes")
    const comment = new Uint8Array(claim.commentBytes ?? 0)
    const locals: Array<Uint8Array> = []
    const directory: Array<Uint8Array> = []
    let offset = 0
    for (const name of names) {
      const encoded = new TextEncoder().encode(name)
      const sizes = (packed: number) =>
        Buffer.concat([u32s(Bun.hash.crc32(body), packed, body.length), u16(encoded.length, 0)])
      const local = Buffer.concat([u32s(0x04034b50), u16(20, 0x800, 0, 0, 0), sizes(body.length), encoded, body])
      directory.push(
        ...[u32s(0x02014b50), u16(20, 20, 0x800, 0, 0, 0), sizes(claim.packedBytes ?? body.length)],
        ...[u16(comment.length, 0, 0), u32s(0, claim.offset ?? offset), encoded, comment]
      )
      locals.push(local)
      offset += local.length
    }
    const listing = Buffer.concat(directory)
    const count = names.length
    const end = Buffer.concat([u32s(0x06054b50), u16(0, 0, count, count), u32s(listing.length, offset), u16(0)])
    return Buffer.concat([...locals, listing, end])
  }

  /**
   * A ZIP of "data.pkl" behind a prefix that holds another directory header where the end record's
   * bare offset points. Readers take that header only when a zip64 extra gives its size.
   */
  const rebased = (withZip64Extra: boolean): Uint8Array => {
    const zip = zipOf("data.pkl")
    const bareOffset = new DataView(zip.buffer, zip.byteOffset + zip.length - 22).getUint32(16, true)
    const extra = withZip64Extra ? 12 : 0
    const prefix = new Uint8Array(bareOffset + 46 + extra + 64)
    prefix.set(u32s(0x04034b50))
    const header = new DataView(prefix.buffer, bareOffset)
    header.setUint32(0, 0x02014b50, true)
    header.setUint32(20, 0xffffffff, true)
    header.setUint16(30, extra, true)
    if (withZip64Extra) {
      header.setUint16(46, 0x0001, true)
      header.setUint16(48, 8, true)
    }
    return Buffer.concat([prefix, zip])
  }

  test.each([
    ["protocol 2", bytes("\x80\x02}q\x00.")],
    ["protocol 5", bytes("\x80\x05\x95\x00\x00\x00\x00")],
    ["a checkpoint, as PyTorch writes one", zipOf("archive/data.pkl", "archive/data/0", "archive/version")],
    ["a pickle at the top of a zip", zipOf("data.pkl")],
    ["a pickle named in capitals", zipOf("archive/DATA.PKL")],
    ["a pickle named with a Kelvin sign, which folds to k", zipOf("archive/data.p\u212Al")],
    ["a zip whose bare offset holds a header that is refused", rebased(false)]
  ])("%s is refused whatever it is called", (_, body) => {
    expect(inspectBytes("pytorch_model.bin", body)).toMatchObject({
      ...{ refused: true, problem: "it is a pickle, which runs code when something loads it" }
    })
  })

  test.each([
    ["more entries than any real model", zipOf(...Array.from({ length: 65_537 }, (_, i) => `${i}`))],
    ["a directory larger than any real model's", zipClaiming(Array(300).fill("a"), { commentBytes: 0xffff })],
    ["entries over each other", zipClaiming(["a", "b"], { offset: 0 })],
    ["entries over each other", zipClaiming(["a", "b"], { packedBytes: 41 })],
    ["an entry outside its data", zipClaiming(["a"], { packedBytes: 6 })]
  ])("a zip with %s is refused", (what, body) => {
    expect(inspectBytes("model.bin", body)).toMatchObject({ refused: true, problem: `it is a ZIP with ${what}` })
  })

  test.each([
    ["whisper weights", bytes("lmgg\x00\x00\x00\x00")],
    ["raw numbers", bytes("\x00\x00\x80\x3f\x00\x00\x00\x40")],
    ["raw numbers that start like a pickle of a later protocol", bytes("\x80\x06\x00\x00\x00\x00")],
    ["raw numbers that start like a pickle of an earlier one", bytes("\x80\x00\x00\x00\x00\x00")],
    ["a zip of something else", zipOf("voices/a.wav", "readme.txt")],
    ["a file that only looks like a zip", bytes("PK\x03\x04 and then nothing a zip would hold")],
    ["a zip whose directory lies about its count", zipOf("data.pkl").map((b, i, a) => (i === a.length - 12 ? 2 : b))],
    ["a zip with a pickle in a directory's name", zipOf("data.pkl/weights", "data.pkl/")],
    ["a zip with names that only start like a pickle", zipOf("data.pk", "data.pkls", "data.p\u212A")],
    ["a zip whose bare offset holds a header that is taken", rebased(true)],
    ["text", bytes('{"a":1}')]
  ])("%s is not refused", (_, body) => {
    expect(inspectBytes("model.bin", body).refused).toBe(false)
  })
})

test("a header of nested arrays is refused, not merely unreadable", () => {
  const nested = newGGUF(0, 1).str("k").put(u32(9), u32(9), u64(1)).bytes()
  expect(inspectBytes("m.gguf", nested).refused).toBe(true)
})

test("each format is recognised by its contents", () => {
  const dir = tempDir()
  const header = new TextEncoder().encode(
    JSON.stringify({
      a: { dtype: "BF16", shape: [1000, 10], data_offsets: [0, 20000] },
      b: { dtype: "F32", shape: [10], data_offsets: [20000, 20040] }
    })
  )
  const length = new Uint8Array(new BigUint64Array([BigInt(header.length)]).buffer)
  fs.writeFileSync(join(dir, "model.safetensors"), Buffer.concat([length, header, new Uint8Array(20040)]))
  fs.writeFileSync(join(dir, "config.json"), `{"model_type":"qwen3"}`)
  fs.writeFileSync(join(dir, "ggml-base.bin"), Buffer.concat([bytes("lmgg"), new Uint8Array(60)]))
  fs.writeFileSync(join(dir, "m.onnx"), new Uint8Array([8, 7, 0, 0]))
  writeGGUF(join(dir, "mmproj.gguf"), { "general.architecture": "clip", "clip.has_vision_encoder": true })
  const inspect = (name: string) => inspectFileSync(join(dir, name))
  expect(inspect("model.safetensors")).toMatchObject({
    ...{ format: { value: "safetensors" }, precision: { value: "BF16" }, architecture: { value: "qwen3" } }
  })
  expect(inspect("ggml-base.bin")).toMatchObject({ format: { value: "ggml" }, architecture: { value: "whisper" } })
  expect(inspect("m.onnx").format.value).toBe("onnx")
  expect(inspect("mmproj.gguf").role).toBe(ROLE_PROJECTOR)
})

test("a file that is not a model says why", () => {
  expect(inspectBytes("m.bin", new Uint8Array([8, 7, 0, 0])).problem).toBe("unrecognized file format")
  expect(inspectBytes("m.gguf", "ab").problem).toBe("file is shorter than any model header")
  const absent = join(tempDir(), "none")
  expect(inspectFileSync(absent).problem).toBe(`open ${absent}: no such file or directory`)
})

test("a file's own facts win over its record, and files not here are missing", () => {
  const dir = splits({
    "w.gguf": {
      "general.architecture": "qwen3",
      "general.file_type": 7,
      "qwen3.context_length": 32768,
      "qwen3.embedding_length": 1024
    }
  })
  const recorded = { ...variantOf("w.gguf", "absent.gguf"), precision: of("Q4_K_M", SOURCE_PINNED) }
  const inspected = inspectVariantSync(recorded, dir)
  expect(inspected.variant).toMatchObject({
    ...{ precision: { value: "Q8_0" }, architecture: { value: "qwen3" } },
    ...{ contextLength: { value: 32768 }, dimensions: { value: 1024 } }
  })
  expect(inspected.missing).toEqual(["absent.gguf"])
})

test("random bytes never throw, or list more files than a model may have", () => {
  let state = 1
  const random = () => (state = (state * 1103515245 + 12345) % 2 ** 31)
  const data = Array.from({ length: 200 }, (_, i) => {
    const b = Uint8Array.from({ length: random() % 96 }, () => random() & 0xff)
    if (i % 2 === 0 && b.length >= 4) b.set(bytes("GGUF"))
    return b
  })
  const name = "m-00001-of-00002.gguf"
  const dir = tempDir()
  for (const seed of [bytes(""), bytes("GGUF\x03" + "\0".repeat(19)), bytes('\x08\0\0\0\0\0\0\0{"a":{}}'), ...data]) {
    fs.writeFileSync(join(dir, name), seed)
    expect(inspectVariantSync(variantOf(name), dir).variant.artifacts.length).toBeLessThanOrEqual(MAX_VARIANT_ARTIFACTS)
  }
})
