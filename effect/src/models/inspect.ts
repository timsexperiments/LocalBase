// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a model file's own bytes say (internal/models/inspect.go). Inspection reads headers and
 * small JSON sidecars only. It never imports, evaluates or runs anything from a model repository.
 */
import { Effect } from "effect"
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs"
import { basename, dirname, join, posix } from "node:path"
import { readHeaderSync, GgufError, type GgufValue } from "../gguf/gguf.ts"
import { compareBytes } from "../structuredoutput/gojson.ts"
import * as J from "./gojson.ts"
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
const MAX_SAFETENSORS_HEADER = 100 * 2 ** 20
const MAX_SIDECAR_BYTES = 4 * 2 ** 20
/**
 * Far beyond any real split set. A shard count comes from a file's own bytes, so it is checked
 * before anything is sized by it.
 */
export const MAX_SPLIT_COUNT = 4096
/** Bounds what inspecting one variant can list. */
export const MAX_VARIANT_ARTIFACTS = 16384

// ---- files --------------------------------------------------------------------------------------

/** Reads up to n bytes at pos; fewer at the end of the file. */
const readAt = (fd: number, n: number, pos: number): Uint8Array => {
  const buf = new Uint8Array(n)
  let got = 0
  while (got < n) {
    const k = readSync(fd, buf, got, n - got, pos + got)
    if (k === 0) break
    got += k
  }
  return buf.subarray(0, got)
}

const withFile = <A>(path: string, orElse: A, f: (fd: number) => A): A => {
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch {
    return orElse
  }
  try {
    return f(fd)
  } catch {
    return orElse
  } finally {
    closeSync(fd)
  }
}

const u32 = (b: Uint8Array, at = 0) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(at, true)
const u16 = (b: Uint8Array, at = 0) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint16(at, true)
const u64 = (b: Uint8Array, at = 0) => new DataView(b.buffer, b.byteOffset, b.byteLength).getBigUint64(at, true)

/** Go's *PathError reason for the common errnos (os.Open's text, as Go words it). */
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

/** The file's first four bytes (little-endian) and its size, or why they could not be read. */
const readMagic = (path: string): { readonly magic: number; readonly size: number } | { readonly problem: string } => {
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch (e) {
    return { problem: openProblem(path, e) }
  }
  try {
    const size = fstatSync(fd).size
    let b: Uint8Array
    try {
      b = readAt(fd, 4, 0)
    } catch {
      b = new Uint8Array(0)
    }
    if (b.length < 4) return { problem: "file is shorter than any model header" }
    return { magic: u32(b), size }
  } catch (e) {
    return { problem: e instanceof Error ? e.message : String(e) }
  } finally {
    closeSync(fd)
  }
}

/** filepath.Ext: the suffix from the last dot of the last element (".onnx" for "/m/.onnx"). */
const goExt = (path: string): string => {
  for (let i = path.length - 1; i >= 0 && path[i] !== "/"; i--) if (path[i] === ".") return path.slice(i)
  return ""
}

// ---- pickles ------------------------------------------------------------------------------------

const EOCD64_LOCATOR_SIG = 0x07064b50
const EOCD64_SIG = 0x06064b50
const CENTRAL_SIG = 0x02014b50
const CENTRAL_LEN = 46
const ZIP64_EXTRA_ID = 0x0001

/**
 * Go's readDirectoryHeader on a reader from pos to the end of the file: the entry's raw name and
 * where the next header starts, or the error Go would return (io.ReadFull's EOF when nothing was
 * left to read, ErrUnexpectedEOF when some was, ErrFormat for anything that is not a header Go
 * accepts, including a size or offset of 0xFFFFFFFF that no zip64 extra field supplies).
 */
const readDirectoryHeader = (
  fd: number,
  pos: number
): { readonly name: Uint8Array; readonly next: number } | "eof" | "unexpected-eof" | "format" => {
  const h = readAt(fd, CENTRAL_LEN, pos)
  if (h.length === 0) return "eof"
  if (h.length < CENTRAL_LEN) return "unexpected-eof"
  if (u32(h) !== CENTRAL_SIG) return "format"
  const nameLen = u16(h, 28)
  const extraLen = u16(h, 30)
  const total = nameLen + extraLen + u16(h, 32)
  const d = readAt(fd, total, pos + CENTRAL_LEN)
  if (total > 0 && d.length === 0) return "eof"
  if (d.length < total) return "unexpected-eof"
  let needUSize = u32(h, 24) === 0xffffffff
  let needCSize = u32(h, 20) === 0xffffffff
  let needHeaderOffset = u32(h, 42) === 0xffffffff
  let extra = d.subarray(nameLen, nameLen + extraLen)
  while (extra.length >= 4) {
    const tag = u16(extra)
    const fieldSize = u16(extra, 2)
    extra = extra.subarray(4)
    if (extra.length < fieldSize) break
    let field = extra.subarray(0, fieldSize)
    extra = extra.subarray(fieldSize)
    if (tag !== ZIP64_EXTRA_ID) continue
    // Each value that is maxed out takes the next 8 bytes, in this order.
    for (const need of [needUSize, needCSize, needHeaderOffset]) {
      if (!need) continue
      if (field.length < 8) return "format"
      field = field.subarray(8)
    }
    needUSize = needCSize = needHeaderOffset = false
  }
  // An uncompressed size of 0xFFFFFFFF alone is accepted (42.zip).
  if (needCSize || needHeaderOffset) return "format"
  return { name: d.slice(0, nameLen), next: pos + CENTRAL_LEN + total }
}

/**
 * The raw names in a ZIP's central directory, as Go's zip.OpenReader lists them, or undefined when
 * Go would not open it (archive/zip readDirectoryEnd and Reader.init).
 */
const zipNames = (fd: number, size: number): Array<Uint8Array> | undefined => {
  let block: Uint8Array = new Uint8Array(0)
  let endOffset = -1
  for (const len of [1024, 65 * 1024]) {
    const n = Math.min(len, size)
    block = readAt(fd, n, size - n)
    const p = findSignatureInBlock(block)
    if (p >= 0) {
      block = block.subarray(p)
      endOffset = size - n + p
      break
    }
    if (n === size) break
  }
  if (endOffset < 0) return undefined
  let records = BigInt(u16(block, 10))
  let dirSize = BigInt(u32(block, 12))
  let dirOffset = BigInt(u32(block, 16))
  const maxInt64 = 2n ** 63n - 1n
  if (records === 0xffffn || dirSize === 0xffffn || dirOffset === 0xffffffffn) {
    // zip64: a locator right before the end record names the zip64 end record.
    if (endOffset >= 20) {
      const loc = readAt(fd, 20, endOffset - 20)
      if (loc.length === 20 && u32(loc) === EOCD64_LOCATOR_SIG && u32(loc, 4) === 0 && u32(loc, 16) === 1) {
        const p = u64(loc, 8)
        // Past int64 the offset is negative to Go, which then keeps the 32-bit record.
        if (p <= maxInt64) {
          if (p > BigInt(size)) return undefined // Go's ReadAt fails
          const rec = readAt(fd, 56, Number(p))
          if (rec.length < 56 || u32(rec) !== EOCD64_SIG) return undefined
          endOffset = Number(p)
          records = u64(rec, 32)
          dirSize = u64(rec, 40)
          dirOffset = u64(rec, 48)
        }
      }
    }
  }
  if (dirSize > maxInt64 || dirOffset > maxInt64) return undefined
  let base = BigInt(endOffset) - dirSize - dirOffset
  const start = base + dirOffset
  if (start < 0n || start >= BigInt(size)) return undefined
  // An archive whose end record names the wrong base: a header Go accepts at the directory's own
  // offset wins.
  if (base > 0n && dirOffset < BigInt(size) && typeof readDirectoryHeader(fd, Number(dirOffset)) === "object") base = 0n
  // Headers are read until one is not a header; the count must agree modulo 65536. Running out of
  // file exactly at a header is io.EOF, which Go returns whatever the count.
  const names: Array<Uint8Array> = []
  let pos = Number(base + dirOffset)
  for (;;) {
    const h = readDirectoryHeader(fd, pos)
    if (h === "format" || h === "unexpected-eof") break
    if (h === "eof") return undefined
    names.push(h.name)
    pos = h.next
  }
  return BigInt(names.length) % 65536n === records % 65536n ? names : undefined
}

const findSignatureInBlock = (b: Uint8Array): number => {
  for (let i = b.length - 22; i >= 0; i--) {
    if (b[i] === 0x50 && b[i + 1] === 0x4b && b[i + 2] === 0x05 && b[i + 3] === 0x06) {
      const n = u16(b, i + 20)
      return n + 22 + i > b.length ? -1 : i // a truncated comment: not an end record Go accepts
    }
  }
  return -1
}

/**
 * strings.EqualFold(filepath.Ext(name), ".pkl") on a raw name: the bytes after the last dot of the
 * last element are ".", p, k, l in any case, where Unicode folding also takes U+212A KELVIN SIGN
 * (E2 84 AA) for k. Other bytes, valid UTF-8 or not, fold to none of these.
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
 * Whether a file is a pickle, or a checkpoint holding one. Names are checked before a download,
 * but weights in this form usually arrive as pytorch_model.bin. The header of a pickle from
 * protocol 2 on is 0x80 and its version, and a PyTorch checkpoint is a ZIP with one inside. Older
 * protocols have no header, and PyTorch doesn't write them.
 */
const isPickled = (path: string, magic: number): boolean => {
  const version = (magic >>> 8) & 0xff
  if ((magic & 0xff) === 0x80 && version >= 2 && version <= 5) return true
  if (magic !== ZIP_MAGIC) return false
  const names = withFile(path, undefined, (fd) => zipNames(fd, fstatSync(fd).size))
  return names?.some(isPklName) ?? false
}

// ---- GGUF ---------------------------------------------------------------------------------------

/** fmt's %v of a float64 (strconv 'g', shortest): exponent form below 1e-4 and from 1e+06. */
const goV = (v: GgufValue): string => {
  if (typeof v === "string") return v
  if (typeof v !== "number") return "[" + v.map((x) => goV(x)).join(" ") + "]"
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

const inspectGGUF = (path: string): FileFacts => {
  const values = readHeaderSync(path, keepInspectKey)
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
  if (arch !== "") ff = { ...ff, architecture: of(arch, SOURCE_INSPECT) }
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
      return refuse(ff, `the header's split.count (${goV(raw)}) is not a plausible number of parts`)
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

const tensorCodec = J.struct<{ readonly dtype: string; readonly shape: ReadonlyArray<bigint> }>("", "struct {...}", {
  dtype: J.field(J.string),
  shape: J.field(J.slice(J.bigint64))
})

const wrap64 = (n: bigint) => BigInt.asIntN(64, n)

/**
 * Reads the JSON header: an 8-byte little-endian length, then the header. The precision is the
 * dtype holding the most parameters.
 */
const inspectSafetensors = (path: string, size: number): FileFacts | undefined => {
  const header = withFile<J.JValue | undefined>(path, undefined, (fd) => {
    const lb = readAt(fd, 8, 0)
    if (lb.length < 8) return undefined
    const n = u64(lb)
    if (n < 2n || n > BigInt(MAX_SAFETENSORS_HEADER) || n + 8n > BigInt(size)) return undefined
    const hd = readAt(fd, Number(n), 8)
    if (hd.length < Number(n) || hd[0] !== 0x7b) return undefined
    const tree = J.parse(hd)
    return tree instanceof J.GoJsonError ? undefined : tree
  })
  if (header === undefined || header.t !== "object") return undefined
  // map[string]json.RawMessage: a later duplicate key wins.
  const tensors = new Map<string, J.JValue>()
  for (const [k, v] of header.entries) tensors.set(k, v)
  const counts = new Map<string, bigint>()
  for (const [name, raw] of tensors) {
    if (name === "__metadata__") continue
    const t = J.unmarshalTree(raw, tensorCodec)
    if (t.err !== undefined || t.value.dtype === "") return undefined
    let p = 1n
    for (const d of t.value.shape) p = wrap64(p * d)
    counts.set(t.value.dtype, wrap64((counts.get(t.value.dtype) ?? 0n) + p))
  }
  let ff = facts({ format: of("safetensors", SOURCE_INSPECT) })
  let best = ""
  let bestN = -1n
  for (const k of [...counts.keys()].sort(compareBytes)) {
    const c = counts.get(k) ?? 0n
    if (c > bestN) {
      best = k
      bestN = c
    }
  }
  if (best !== "") ff = { ...ff, precision: of(best, SOURCE_INSPECT) }
  // Sidecar config files name the architecture; they are data, never code.
  const arch = sidecarArchitecture(dirname(path))
  if (arch !== "") ff = { ...ff, architecture: of(arch, SOURCE_INSPECT) }
  return ff
}

const sidecarCodec = J.stringMap(J.anyValue)

/** The architecture a sidecar config.json (model_type) or model_index.json (_class_name) names. */
export const sidecarArchitecture = (dir: string): string => {
  const read = (name: string): Readonly<Record<string, J.JValue>> | undefined =>
    withFile(join(dir, name), undefined, (fd) => {
      const b = readAt(fd, MAX_SIDECAR_BYTES + 1, 0)
      if (b.length > MAX_SIDECAR_BYTES) return undefined
      const r = J.unmarshal(b, sidecarCodec)
      if (r.err !== undefined || r.value === J.NIL_MAP) return undefined
      return r.value
    })
  const stringAt = (m: Readonly<Record<string, J.JValue>> | undefined, key: string): string => {
    const v = m?.[key]
    return v !== undefined && v.t === "string" ? v.v : ""
  }
  const modelType = stringAt(read("config.json"), "model_type")
  if (modelType !== "") return modelType
  return stringAt(read("model_index.json"), "_class_name")
}

// ---- files and variants -------------------------------------------------------------------------

/**
 * Identifies a file by its header (Go's InspectFile). The extension is a hint for formats without
 * a magic number (ONNX), never proof.
 */
export const inspectFileSync = (path: string): FileFacts => {
  const r = readMagic(path)
  if ("problem" in r) return facts({ problem: r.problem })
  if (r.magic === GGUF_MAGIC) return inspectGGUF(path)
  if (r.magic === GGML_MAGIC) {
    return facts({ format: of("ggml", SOURCE_INSPECT), architecture: of("whisper", SOURCE_INSPECT) })
  }
  if (isPickled(path, r.magic)) {
    return facts({ refused: true, problem: "it is a pickle, which runs code when something loads it" })
  }
  const st = inspectSafetensors(path, r.size)
  if (st !== undefined) return st
  if (goExt(path).toLowerCase() === ".onnx") {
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
 * Merges what the files in dir say into a copy of v, and lists missing required files, including
 * the other shards of a split GGUF (Go's InspectVariant).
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

/** {@link inspectFileSync} as an Effect. */
export const inspectFile = Effect.fn("models.inspectFile")(function* (path: string) {
  return inspectFileSync(path)
})

/** {@link inspectVariantSync} as an Effect. */
export const inspectVariant = Effect.fn("models.inspectVariant")(function* (v: Variant, dir: string) {
  return inspectVariantSync(v, dir)
})
