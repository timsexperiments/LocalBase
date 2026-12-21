// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/models: inspect_limits_test.go, inspect_pickle_test.go and the seeds of
 * inspect_fuzz_test.go (plus random bytes under the same name).
 */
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
import { artifact, ROLE_WEIGHTS, type Variant, variant } from "../../src/models/model.ts"
import { newGGUF, u32, u64 } from "../gguf/builder.ts"
import { type KV, tempDir, writeGGUF, zipOf } from "./helpers.ts"

const variantOf = (...names: ReadonlyArray<string>): Variant =>
  variant({ id: "v", artifacts: names.map((n) => artifact({ filename: n, role: ROLE_WEIGHTS, required: true })) })

const splitHeader = (dir: string, name: string, kv: Readonly<Record<string, KV>>): string => {
  const path = join(dir, name)
  writeGGUF(path, kv, 0)
  return path
}

describe("implausible splits are refused (TestImplausibleSplitsAreRefused)", () => {
  const huge = { u64: 1_000_000_000_000 }
  test.each([
    ["huge count", "m-00001-of-00002.gguf", { "split.count": huge }, "split.count"],
    ["huge count, one part by name", "m-00001-of-00001.gguf", { "split.count": huge }, "split.count"],
    ["huge count, no part in the name", "m.gguf", { "split.count": huge }, "split.count"],
    ["just over the limit", "m.gguf", { "split.count": { u64: MAX_SPLIT_COUNT + 1 } }, "split.count"],
    ["not a number", "m.gguf", { "split.count": "many" }, "split.count"],
    ["past what a number can say", "m.gguf", { "split.count": { u64: 1n << 62n } }, "split.count"],
    ["contradicts the name", "m-00001-of-00002.gguf", { "split.count": { u64: 3 } }, "file name"],
    [
      "index past the count",
      "m-00001-of-00002.gguf",
      { "split.count": { u64: 2 }, "split.no": { u64: 2 } },
      "split.no"
    ],
    [
      "index contradicts the name",
      "m-00001-of-00002.gguf",
      { "split.count": { u64: 2 }, "split.no": { u64: 1 } },
      "split.no"
    ],
    ["name claims too many parts", "m-00001-of-99999.gguf", {}, "file name"]
  ] as ReadonlyArray<readonly [string, string, Readonly<Record<string, KV>>, string]>)(
    "%s",
    (_name, file, kv, want) => {
      const dir = tempDir()
      const ff = inspectFileSync(splitHeader(dir, file, kv))
      expect(ff.refused).toBe(true)
      expect(ff.problem).toContain(want)
      expect(ff.splitCount).toBe(0)
      const inspected = inspectVariantSync(variantOf(file), dir)
      expect(inspected.variant.artifacts.length).toBe(1)
      expect(inspected.problems.length).toBe(1)
    }
  )

  test("the problems read as Go's", () => {
    const dir = tempDir()
    expect(inspectFileSync(splitHeader(dir, "a.gguf", { "split.count": huge })).problem).toBe(
      "the header's split.count (1e+12) is not a plausible number of parts"
    )
    expect(inspectFileSync(splitHeader(dir, "b.gguf", { "split.count": "many" })).problem).toBe(
      "the header's split.count (many) is not a plausible number of parts"
    )
    expect(inspectFileSync(splitHeader(dir, "c.gguf", { "split.count": { u64: 4097 } })).problem).toBe(
      "the header's split.count (4097) is not a plausible number of parts"
    )
    expect(inspectFileSync(splitHeader(dir, "m-00001-of-00002.gguf", { "split.count": { u64: 3 } })).problem).toBe(
      "the header says it is one of 3 parts, the file name says 2"
    )
    expect(
      inspectFileSync(splitHeader(dir, "n-00001-of-00002.gguf", { "split.count": { u64: 2 }, "split.no": { u64: 1 } }))
        .problem
    ).toBe("the header's split.no (1) does not fit part 1 of 2")
    expect(inspectFileSync(splitHeader(dir, "m-00001-of-99999.gguf", {})).problem).toBe(
      "the file name says it is one of 99999 parts, more than any real split set"
    )
  })
})

test("real split sets keep working, by header and by name alone (TestRealSplitsStillExpand)", () => {
  let dir = tempDir()
  splitHeader(dir, "m-00001-of-00003.gguf", { "split.count": { u64: 3 }, "split.no": { u64: 0 } })
  splitHeader(dir, "m-00002-of-00003.gguf", { "split.count": { u64: 3 }, "split.no": { u64: 1 } })
  let inspected = inspectVariantSync(variantOf("m-00001-of-00003.gguf"), dir)
  expect(inspected.variant.artifacts.length).toBe(3)
  expect(inspected.missing).toEqual(["m-00003-of-00003.gguf"])
  dir = tempDir()
  splitHeader(dir, "n-00001-of-00002.gguf", {})
  inspected = inspectVariantSync(variantOf("n-00001-of-00002.gguf"), dir)
  expect(inspected.variant.artifacts.length).toBe(2)
  expect(inspected.missing.length).toBe(1)
})

test("an added shard keeps the source's place, without its URL", () => {
  const dir = tempDir()
  splitHeader(dir, "m-00001-of-00002.gguf", { "split.count": { u64: 2 } })
  const v = variant({
    id: "v",
    artifacts: [
      artifact({
        filename: "m-00001-of-00002.gguf",
        role: ROLE_WEIGHTS,
        required: true,
        source: {
          kind: "huggingface",
          repo: "o/r",
          revision: "abc",
          path: "q/m-00001-of-00002.gguf",
          url: "https://x",
          authProfile: "hf"
        }
      })
    ]
  })
  const added = inspectVariantSync(v, dir).variant.artifacts[1]
  expect(added).toEqual(
    artifact({
      filename: "m-00002-of-00002.gguf",
      role: ROLE_WEIGHTS,
      required: true,
      source: {
        kind: "huggingface",
        repo: "o/r",
        revision: "abc",
        path: "q/m-00002-of-00002.gguf",
        url: "",
        authProfile: "hf"
      }
    })
  )
})

test("the largest set a file may claim stays cheap to inspect (TestLargestAllowedSplit)", () => {
  const dir = tempDir()
  const name = `m-00001-of-${String(MAX_SPLIT_COUNT).padStart(5, "0")}.gguf`
  splitHeader(dir, name, { "split.count": { u64: MAX_SPLIT_COUNT } })
  const inspected = inspectVariantSync(variantOf(name), dir)
  expect(inspected.variant.artifacts.length).toBe(MAX_SPLIT_COUNT)
  expect(inspected.missing.length).toBe(MAX_SPLIT_COUNT - 1)
})

test("a sidecar is read up to its limit, however large the file is (TestSidecarsAreReadWithinTheirLimit)", () => {
  const dir = tempDir()
  const path = join(dir, "config.json")
  fs.writeFileSync(path, "")
  fs.truncateSync(path, 256 * 2 ** 20) // sparse
  const before = process.memoryUsage().rss
  expect(sidecarArchitecture(dir)).toBe("")
  expect(process.memoryUsage().rss - before).toBeLessThan(64 * 2 ** 20)
  // Within the limit, config.json's model_type, then model_index.json's _class_name.
  fs.writeFileSync(path, `null`)
  fs.writeFileSync(join(dir, "model_index.json"), `{"_class_name":"FluxPipeline"}`)
  expect(sidecarArchitecture(dir)).toBe("FluxPipeline")
  fs.writeFileSync(path, `{"model_type":"llama"}`)
  expect(sidecarArchitecture(dir)).toBe("llama")
})

test("a nested header is refused, not merely unreadable (TestNestedHeaderIsRefused)", () => {
  const path = join(tempDir(), "m.gguf")
  fs.writeFileSync(path, newGGUF(0, 1).str("k").put(u32(9), u32(9), u64(1)).bytes())
  expect(inspectFileSync(path).refused).toBe(true)
})

describe("pickles", () => {
  const named = (name: string, body: Uint8Array | string) => {
    const p = join(tempDir(), name)
    fs.writeFileSync(p, body)
    return p
  }
  const bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0))

  /**
   * zipOf("data.pkl") after a prefix, so its end record names a base past 0. At the directory's
   * bare offset (inside the prefix) sits one more directory header, with no name, a compressed
   * size of 0xFFFFFFFF and, when zip64, the extra field that supplies it. archive/zip uses base 0
   * only when that header reads.
   */
  const rebased = (zip64: boolean): Uint8Array => {
    const z = zipOf("data.pkl")
    const eocd = new DataView(z.buffer, z.byteOffset + z.length - 22)
    const dirOffset = eocd.getUint32(16, true)
    const extra = zip64 ? 12 : 0
    const prefix = new Uint8Array(dirOffset + 46 + extra + 64)
    prefix.set([0x50, 0x4b, 0x03, 0x04]) // a local header's signature, as every ZIP starts
    const h = new DataView(prefix.buffer, dirOffset)
    h.setUint32(0, 0x02014b50, true)
    h.setUint32(20, 0xffffffff, true) // compressed size
    h.setUint16(30, extra, true)
    if (zip64) {
      h.setUint16(46, 0x0001, true)
      h.setUint16(48, 8, true)
    }
    return Buffer.concat([prefix, z])
  }

  test.each([
    ["protocol 2", bytes("\x80\x02}q\x00.")],
    ["protocol 3", bytes("\x80\x03}q\x00.")],
    ["protocol 4", bytes("\x80\x04\x95\x00\x00\x00\x00")],
    ["protocol 5", bytes("\x80\x05\x95\x00\x00\x00\x00")],
    ["a checkpoint, as PyTorch writes one", zipOf("archive/data.pkl", "archive/data/0", "archive/version")],
    ["a pickle at the top of a zip", zipOf("data.pkl")],
    ["a pickle named in capitals", zipOf("archive/DATA.PKL")],
    // strings.EqualFold folds U+212A KELVIN SIGN to k.
    ["a pickle named with a Kelvin sign", zipOf("archive/data.p\u212Al")],
    // Go lists from the end record's base: the header at the bare offset has no zip64 extra for
    // its 0xFFFFFFFF size, so Go does not take it.
    ["a zip whose bare offset holds a header Go refuses", rebased(false)]
  ])("%s is refused whatever it is called (TestAPickleIsRefusedWhateverItIsCalled)", (_name, body) => {
    const ff = inspectFileSync(named("pytorch_model.bin", body))
    expect(ff.refused).toBe(true)
  })

  test.each([
    ["whisper weights", bytes("lmgg\x00\x00\x00\x00")],
    ["raw numbers", bytes("\x00\x00\x80\x3f\x00\x00\x00\x40")],
    ["raw numbers that start like a pickle of no known version", bytes("\x80\x06\x00\x00\x00\x00")],
    ["raw numbers that start with the same byte", bytes("\x80\x00\x00\x00\x00\x00")],
    ["a zip of something else", zipOf("voices/a.wav", "readme.txt")],
    ["a file that only looks like a zip", bytes("PK\x03\x04 and then nothing a zip would hold")],
    ["a zip whose directory lies about its count", zipOf("data.pkl").map((b, i, a) => (i === a.length - 12 ? 2 : b))],
    ["a zip with a pickle in a directory's name", zipOf("data.pkl/weights", "data.pkl/")],
    ["a zip with names that only start like a pickle", zipOf("data.pk", "data.pkls", "data.p\u212A")],
    // The header at the bare offset carries its size in a zip64 extra, so Go lists from there.
    ["a zip whose bare offset holds a header Go takes", rebased(true)],
    ["text", bytes('{"a":1}')]
  ])("%s is not refused (TestFilesThatAreNotPicklesAreNotRefused)", (_name, body) => {
    const ff = inspectFileSync(named("model.bin", body))
    expect(ff.refused).toBe(false)
  })

  test("a refused pickle says why (TestARefusedPickleSaysWhy)", () => {
    expect(inspectFileSync(named("pytorch_model.bin", bytes("\x80\x02}q\x00."))).problem).toBe(
      "it is a pickle, which runs code when something loads it"
    )
  })
})

describe("whatever the file says, inspection stays within its limits (FuzzInspectVariant)", () => {
  const seeds: Array<Uint8Array> = [
    new Uint8Array(0),
    new TextEncoder().encode("GGUF"),
    new TextEncoder().encode("GGUF\x03" + "\x00".repeat(19)),
    Uint8Array.of(8, 0, 0, 0, 0, 0, 0, 0, 0x7b, 0x22, 0x61, 0x22, 0x3a, 0x7b, 0x7d, 0x7d), // safetensors
    new TextEncoder().encode("lmgg")
  ]
  let state = 1
  const random = () => {
    state = (state * 1103515245 + 12345) % 2 ** 31
    return state
  }
  for (let i = 0; i < 200; i++) {
    const b = new Uint8Array(random() % 96)
    for (let j = 0; j < b.length; j++) b[j] = random() & 0xff
    if (i % 2 === 0 && b.length >= 4) b.set([0x47, 0x47, 0x55, 0x46], 0) // GGUF
    seeds.push(b)
  }
  test("seeds and random bytes", () => {
    for (const data of seeds) {
      const dir = tempDir()
      const name = "m-00001-of-00002.gguf"
      fs.writeFileSync(join(dir, name), data)
      const inspected = inspectVariantSync(variantOf(name), dir)
      expect(inspected.variant.artifacts.length).toBeLessThanOrEqual(MAX_VARIANT_ARTIFACTS)
    }
  })
})
