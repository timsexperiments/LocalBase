// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a model file's own bytes say. Inspection reads headers and small JSON sidecars only. It never
 * imports, evaluates or runs anything from a model repository.
 */
import { Result, Schema } from "effect"
import { closeSync, openSync, statSync } from "node:fs"
import { basename, dirname, join, posix } from "node:path"
import { readHeaderSync, GgufError, type GgufValue } from "../gguf/gguf.ts"
import {
  type Artifact,
  artifact,
  type IntFact,
  known,
  merge,
  of,
  ROLE_PROJECTOR,
  ROLE_WEIGHTS,
  SOURCE_INSPECT,
  type StringFact,
  unknownInt,
  unknownString,
  type Variant
} from "./model.ts"
import { compareBytes } from "../shared/order.ts"
import { perFile } from "../shared/fileCache.ts"
import { readAt, withFile } from "../shared/readAt.ts"
import { jsonReader } from "../shared/schema.ts"
import { pictureArchitectureOf } from "./pictureFamily.ts"
import { readSafetensorsSync, SafetensorsError } from "./safetensors.ts"
import { ZipError, zipNames } from "./zip.ts"

/** What one file's own bytes say. */
export interface FileFacts {
  readonly format: StringFact
  readonly architecture: StringFact
  readonly precision: StringFact
  readonly contextLength: IntFact
  readonly dimensions: IntFact
  /** projector, ... when the header says so */
  readonly role: string
  /** 1-based shard number, 0 when not split */
  readonly splitIndex: number
  readonly splitCount: number
  /** why nothing could be read */
  readonly problem: string
  /** The header breaks the format or contradicts itself, so the file is never imported. problem says why. */
  readonly refused: boolean
}

const NO_FACTS: FileFacts = {
  format: unknownString,
  architecture: unknownString,
  precision: unknownString,
  contextLength: unknownInt,
  dimensions: unknownInt,
  role: "",
  splitIndex: 0,
  splitCount: 0,
  problem: "",
  refused: false
}

const facts = (f: Partial<FileFacts>): FileFacts => ({ ...NO_FACTS, ...f })

/** GGUF general.file_type values (llama.cpp LLAMA_FTYPE). */
const GGUF_FILE_TYPES: ReadonlyMap<number, string> = new Map([
  [0, "F32"],
  [1, "F16"],
  [2, "Q4_0"],
  [3, "Q4_1"],
  [7, "Q8_0"],
  [8, "Q5_0"],
  [9, "Q5_1"],
  [10, "Q2_K"],
  [11, "Q3_K_S"],
  [12, "Q3_K_M"],
  [13, "Q3_K_L"],
  [14, "Q4_K_S"],
  [15, "Q4_K_M"],
  [16, "Q5_K_S"],
  [17, "Q5_K_M"],
  [18, "Q6_K"],
  [19, "IQ2_XXS"],
  [20, "IQ2_XS"],
  [21, "Q2_K_S"],
  [22, "IQ3_XS"],
  [23, "IQ3_XXS"],
  [24, "IQ1_S"],
  [25, "IQ4_NL"],
  [26, "IQ3_S"],
  [27, "IQ3_M"],
  [28, "IQ2_S"],
  [29, "IQ2_M"],
  [30, "IQ4_XS"],
  [31, "IQ1_M"],
  [32, "BF16"],
  [36, "TQ1_0"],
  [37, "TQ2_0"],
  [38, "MXFP4_MOE"]
])

const SHARD_NAME_RE = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/

const GGUF_MAGIC = 0x46554747 // "GGUF"
const GGML_MAGIC = 0x67676d6c // whisper.cpp "ggml"
const ZIP_MAGIC = 0x04034b50 // "PK\x03\x04"
const MAX_SIDECAR_BYTES = 4 * 2 ** 20
/**
 * Far beyond any real split set. A shard count comes from a file's own bytes, so it is checked
 * before anything is sized by it.
 */
export const MAX_SPLIT_COUNT = 4096
/** Bounds what inspecting one variant can list. */
export const MAX_VARIANT_ARTIFACTS = 16384

// ---- files --------------------------------------------------------------------------------------

const u32 = (b: Uint8Array, at = 0) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(at, true)

/** The reason for the common errnos when a file cannot be opened. */
const openProblem = (path: string, e: unknown): string => {
  const code = typeof e === "object" && e !== null && "code" in e ? String(e.code) : ""
  const reason: Readonly<Record<string, string>> = {
    ENOENT: "no such file or directory",
    EACCES: "permission denied",
    EISDIR: "is a directory",
    ENOTDIR: "not a directory",
    ELOOP: "too many levels of symbolic links"
  }
  return `open ${path}: ${reason[code] ?? (e instanceof Error ? e.message : String(e))}`
}

/** The file's first four bytes (little-endian), or why they could not be read. */
const readMagic = (path: string): { readonly magic: number } | { readonly problem: string } => {
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch (e) {
    return { problem: openProblem(path, e) }
  }
  try {
    let b: Uint8Array
    try {
      b = readAt(fd, 4, 0)
    } catch {
      b = new Uint8Array(0)
    }
    if (b.length < 4) return { problem: "file is shorter than any model header" }
    return { magic: u32(b) }
  } catch (e) {
    return { problem: e instanceof Error ? e.message : String(e) }
  } finally {
    closeSync(fd)
  }
}

/** The suffix from the last dot of the last element (".onnx" for "/m/.onnx"). */
const extensionOf = (path: string): string => {
  for (let i = path.length - 1; i >= 0 && path[i] !== "/"; i--) if (path[i] === ".") return path.slice(i)
  return ""
}

// ---- pickles ------------------------------------------------------------------------------------

/**
 * Whether a raw name ends in .pkl: the bytes after the last dot of the last element are ".", p, k, l in any
 * case, where Unicode folding also takes U+212A KELVIN SIGN (E2 84 AA) for k. Other bytes, valid UTF-8 or
 * not, fold to none of these.
 */
const isPklName = (name: Uint8Array): boolean => {
  let dot = -1
  for (let i = name.length - 1; i >= 0 && name[i] !== 0x2f; i--) {
    if (name[i] === 0x2e) {
      dot = i
      break
    }
  }
  if (dot < 0) return false
  const ext = name.subarray(dot + 1)
  const isK = (at: number) =>
    ext[at] === 0x6b || ext[at] === 0x4b ? 1 : ext[at] === 0xe2 && ext[at + 1] === 0x84 && ext[at + 2] === 0xaa ? 3 : 0
  if (ext[0] !== 0x70 && ext[0] !== 0x50) return false
  const k = isK(1)
  if (k === 0) return false
  return ext.length === 2 + k && (ext[1 + k] === 0x6c || ext[1 + k] === 0x4c)
}

/**
 * Why a file is refused as a pickle, a checkpoint holding one, or a ZIP that can't be searched for one.
 * Names are checked before a download, but weights in this form usually arrive as pytorch_model.bin. The header of a pickle from
 * protocol 2 on is 0x80 and its version, and a PyTorch checkpoint is a ZIP with one inside. Older
 * protocols have no header, and PyTorch doesn't write them.
 */
const refusedAsPickle = (path: string, magic: number): string | undefined => {
  const isPickle = "it is a pickle, which runs code when something loads it"
  const version = (magic >>> 8) & 0xff
  if ((magic & 0xff) === 0x80 && version >= 2 && version <= 5) return isPickle
  if (magic !== ZIP_MAGIC) return undefined
  const names = withFile(path, undefined, zipNames)
  if (names instanceof ZipError) return names.message
  return names?.some(isPklName) === true ? isPickle : undefined
}

// ---- GGUF ---------------------------------------------------------------------------------------

/** The shortest digits that read back; exponent form below 1e-4 and from 1e+06. */
const showValue = (v: GgufValue): string => {
  if (typeof v === "string") return v
  if (typeof v !== "number") return "[" + v.map((x) => showValue(x)).join(" ") + "]"
  if (Number.isNaN(v)) return "NaN"
  if (!Number.isFinite(v)) return v > 0 ? "+Inf" : "-Inf"
  if (v === 0) return Object.is(v, -0) ? "-0" : "0"
  const [mant = "", expText = "0"] = v.toExponential().split("e")
  const exp = Number(expText)
  if (exp < -4 || exp >= 6) {
    return `${mant}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`
  }
  return String(v)
}

const keepInspectKey = (k: string): boolean =>
  k === "general.architecture" ||
  k === "general.file_type" ||
  k === "split.count" ||
  k === "split.no" ||
  k === "clip.projector_type" ||
  k === "clip.has_vision_encoder" ||
  k === "clip.has_audio_encoder" ||
  k.endsWith(".context_length") ||
  k.endsWith(".embedding_length")

/** Marks a file whose header cannot be trusted. It claims no split, so nothing is derived from its numbers. */
const refuse = (ff: FileFacts, why: string): FileFacts => ({
  ...ff,
  problem: why,
  refused: true,
  splitIndex: 0,
  splitCount: 0
})

const ggufHeader = perFile(
  (path) => readHeaderSync(path, keepInspectKey),
  (values) => !(values instanceof GgufError)
)

/** What converters write for picture models: nothing, or a name that several families share. */
const PICTURE_ARCHITECTURE = /^(|sd\w*|flux\w*|lumina2|z.?image)$/

const inspectGGUF = (path: string): FileFacts => {
  const values = ggufHeader(path)
  let ff = facts({ format: of("gguf", SOURCE_INSPECT) })
  let nameIndex = 0
  let nameCount = 0
  const m = SHARD_NAME_RE.exec(basename(path))
  if (m !== null) {
    nameIndex = Number(m[2])
    nameCount = Number(m[3])
  }
  if (nameCount > MAX_SPLIT_COUNT) {
    return refuse(ff, `the file name says it is one of ${nameCount} parts, more than any real split set`)
  }
  ff = { ...ff, splitIndex: nameIndex, splitCount: nameCount }
  if (values instanceof GgufError) {
    if (values.nestedArray) return refuse(ff, "the GGUF header is not valid: " + values.message)
    return { ...ff, problem: "GGUF header could not be read: " + values.message }
  }
  const num = (k: string): number | undefined => {
    const f = values.get(k)
    if (typeof f !== "number" || !Number.isInteger(f) || f < 0 || f > 1e12) return undefined
    return f
  }
  const archValue = values.get("general.architecture")
  const arch = typeof archValue === "string" ? archValue : ""
  const picture = PICTURE_ARCHITECTURE.test(arch) ? pictureArchitectureOf(path) : undefined
  if (picture !== undefined || arch !== "") ff = { ...ff, architecture: of(picture ?? arch, SOURCE_INSPECT) }
  if (arch === "clip" || values.get("clip.has_vision_encoder") === 1 || values.get("clip.has_audio_encoder") === 1) {
    ff = { ...ff, role: ROLE_PROJECTOR }
  }
  const t = num("general.file_type")
  const precision = t === undefined ? undefined : GGUF_FILE_TYPES.get(t)
  if (precision !== undefined) ff = { ...ff, precision: of(precision, SOURCE_INSPECT) }
  if (arch !== "") {
    const ctx = num(arch + ".context_length")
    if (ctx !== undefined && ctx > 0) ff = { ...ff, contextLength: of(ctx, SOURCE_INSPECT) }
    const dims = num(arch + ".embedding_length")
    if (dims !== undefined && dims > 0) ff = { ...ff, dimensions: of(dims, SOURCE_INSPECT) }
  }
  const raw = values.get("split.count")
  if (raw !== undefined) {
    const n = num("split.count")
    if (n === undefined || n > MAX_SPLIT_COUNT) {
      return refuse(ff, `the header's split.count (${showValue(raw)}) is not a plausible number of parts`)
    }
    if (n > 1 && nameCount !== 0 && n !== nameCount) {
      return refuse(ff, `the header says it is one of ${n} parts, the file name says ${nameCount}`)
    }
    if (n > 1) {
      ff = { ...ff, splitCount: n }
      const i = num("split.no")
      if (i !== undefined) {
        if (i >= n || (nameIndex !== 0 && i + 1 !== nameIndex)) {
          return refuse(ff, `the header's split.no (${i}) does not fit part ${nameIndex} of ${n}`)
        }
        ff = { ...ff, splitIndex: i + 1 }
      }
    }
  }
  return ff
}

// ---- safetensors --------------------------------------------------------------------------------

const readHeader = jsonReader(Schema.Record(Schema.String, Schema.Unknown))

/** The precision is the dtype holding the most parameters. */
const inspectSafetensors = (path: string): FileFacts | undefined => {
  const tensors = readSafetensorsSync(path)
  if (tensors === undefined) return undefined
  let ff = facts({ format: of("safetensors", SOURCE_INSPECT) })
  if (tensors instanceof SafetensorsError) return refuse(ff, tensors.message)
  const counts = new Map<string, number>()
  for (const { dtype, shape } of Object.values(tensors)) {
    counts.set(dtype, (counts.get(dtype) ?? 0) + shape.reduce((product, dimension) => product * dimension, 1))
  }
  let best = ""
  let bestN = -1
  for (const k of [...counts.keys()].sort(compareBytes)) {
    const c = counts.get(k) ?? 0
    if (c > bestN) {
      best = k
      bestN = c
    }
  }
  if (best !== "") ff = { ...ff, precision: of(best, SOURCE_INSPECT) }
  // Sidecar config files name the architecture of the rest; they are data, never code.
  const arch = pictureArchitectureOf(path) ?? sidecarArchitecture(dirname(path))
  if (arch !== "") ff = { ...ff, architecture: of(arch, SOURCE_INSPECT) }
  return ff
}

/** The architecture a sidecar config.json (model_type) or model_index.json (_class_name) names. */
export const sidecarArchitecture = (dir: string): string => {
  const read = (name: string, key: string): string =>
    withFile(join(dir, name), "", (fd) => {
      const b = readAt(fd, MAX_SIDECAR_BYTES + 1, 0)
      const config = b.length > MAX_SIDECAR_BYTES ? undefined : Result.getOrUndefined(readHeader(b))
      const named = config?.[key]
      return typeof named === "string" ? named : ""
    })
  return read("config.json", "model_type") || read("model_index.json", "_class_name")
}

// ---- files and variants -------------------------------------------------------------------------

/** Identifies a file by its header. The extension is a hint for formats without a magic number (ONNX), never proof. */
export const inspectFileSync = (path: string): FileFacts => {
  const r = readMagic(path)
  if ("problem" in r) return facts({ problem: r.problem })
  if (r.magic === GGUF_MAGIC) return inspectGGUF(path)
  if (r.magic === GGML_MAGIC) {
    return facts({ format: of("ggml", SOURCE_INSPECT), architecture: of("whisper", SOURCE_INSPECT) })
  }
  const pickled = refusedAsPickle(path, r.magic)
  if (pickled !== undefined) return refuse(facts({}), pickled)
  const st = inspectSafetensors(path)
  if (st !== undefined) return st
  if (extensionOf(path).toLowerCase() === ".onnx") {
    // ONNX is protobuf without a magic number: field 1 (ir_version, varint) normally comes first.
    const first = withFile(path, undefined, (fd) => readAt(fd, 1, 0)[0])
    if (first === 0x08) return facts({ format: of("onnx", SOURCE_INSPECT) })
  }
  return facts({ problem: "unrecognized file format" })
}

/** The result of checking a variant's files in a directory. */
export interface Inspection {
  readonly variant: Variant
  /** required artifacts not present (or still partial) */
  readonly missing: ReadonlyArray<string>
  /** files that could not be identified */
  readonly problems: ReadonlyArray<string>
}

/** Whether every required artifact is present. */
export const complete = (i: Inspection): boolean => i.missing.length === 0

const regularFile = (path: string): { readonly size: number } | undefined => {
  try {
    const st = statSync(path)
    return st.isFile() ? { size: st.size } : undefined
  } catch {
    return undefined
  }
}

/**
 * Merges what the files in dir say into a copy of v, and lists missing required files, including the
 * other shards of a split GGUF.
 */
export const inspectVariantSync = (v: Variant, dir: string): Inspection => {
  const artifacts: Array<Artifact> = [...v.artifacts]
  const missing: Array<string> = []
  const problems: Array<string> = []
  const have = new Set(v.artifacts.map((a) => a.filename))
  const weights: Array<FileFacts> = []
  for (const a of v.artifacts) {
    const path = join(dir, a.filename)
    const st = regularFile(path)
    if (st === undefined || (a.sizeBytes > 0 && st.size !== a.sizeBytes)) {
      if (a.required) missing.push(a.filename)
      continue
    }
    const ff = inspectFileSync(path)
    if (ff.problem !== "") problems.push(`${a.filename}: ${ff.problem}`)
    if (ff.splitCount > 1) {
      const m = SHARD_NAME_RE.exec(a.filename)
      if (m !== null) {
        for (let i = 1; i <= ff.splitCount; i++) {
          const name = `${m[1]}-${String(i).padStart(5, "0")}-of-${String(ff.splitCount).padStart(5, "0")}.gguf`
          if (have.has(name)) continue
          if (artifacts.length >= MAX_VARIANT_ARTIFACTS) {
            problems.push(`${a.filename}: the variant lists more than ${MAX_VARIANT_ARTIFACTS} files`)
            break
          }
          have.add(name)
          // A shard the record did not list joins the variant when it is present, and is missing otherwise.
          const path = a.source.path === "" ? "" : posix.join(posix.dirname(a.source.path), name).replace(/^\.\//, "")
          artifacts.push(
            artifact({ filename: name, role: ROLE_WEIGHTS, required: true, source: { ...a.source, url: "", path } })
          )
          if (regularFile(join(dir, name)) === undefined) missing.push(name)
        }
      }
    }
    if (a.role === ROLE_WEIGHTS && ff.role !== ROLE_PROJECTOR) weights.push(ff)
  }
  // The first readable weights file speaks for the variant (shard 1 of a split set holds the metadata).
  let out: Variant = { ...v, artifacts }
  const ordered = weights.map((ff, i) => ({ ff, i })).sort((x, y) => x.ff.splitIndex - y.ff.splitIndex || x.i - y.i)
  for (const { ff } of ordered) {
    if (ff.problem !== "" && !known(ff.format)) continue
    out = {
      ...out,
      format: merge(out.format, ff.format),
      architecture: merge(out.architecture, ff.architecture),
      precision: merge(out.precision, ff.precision),
      contextLength: merge(out.contextLength, ff.contextLength),
      dimensions: merge(out.dimensions, ff.dimensions)
    }
    break
  }
  missing.sort(compareBytes)
  return { variant: out, missing, problems }
}
