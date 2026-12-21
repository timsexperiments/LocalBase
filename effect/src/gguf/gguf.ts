// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * GGUF header reading (internal/gguf): only the keys that size the KV cache,
 * the capability keys, and the tensor table, never tensor data. The same
 * bounds as Go against corrupt or hostile headers: total work, kept bytes,
 * skipped bytes, no arrays of arrays, and a stack that never grows with input.
 *
 * The parser is plain synchronous TypeScript over a {@link ByteSource}; the
 * file readers return `T | GgufError`, and `Effect` wrappers sit at the end.
 */
import { Data, Effect } from "effect"
import { closeSync, fstatSync, openSync, readSync } from "node:fs"
import { basename, dirname, join } from "node:path"

const GGUF_MAGIC = 0x46554747
const MAX_KV_COUNT = 1_000_000
const MAX_KEPT_ARRAY_ELEMENTS = 4096
const MAX_KEPT_STRING_BYTES = 256
const MAX_PARSE_WORK = 8_000_000
const SWA_UBATCH_TOKENS = 512
const KV_CELL_PADDING = 256
const HYBRID_QWEN_FULL_ATTN_INTERVAL = 4
const RECURRENT_STATE_BYTES = 4
const MAX_SSM_KERNEL = 64
const MAX_SSM_SIZE = 65536
const Q8_BLOCK_SIZE = 32
const MAX_BLOCK_COUNT = 4096
const MAX_HEAD_COUNT = 4096
const MAX_HEAD_LENGTH = 65536
const MAX_TOKENS = 2 ** 31

/** Bounds what one header can make the gateway hold: kept strings and tensor table entries. */
export const MAX_KEPT_BYTES = 64 * 2 ** 20
/** Bounds how much of a file a header may ask to step over. */
export const MAX_SKIPPED_BYTES = 2 * 2 ** 30
export const MAX_TENSOR_COUNT = 2 ** 20
/** What a tensor table entry costs beyond its name. */
const TENSOR_ENTRY_BYTES = 112

export const GGUF_TYPE_STRING = 8
export const GGUF_TYPE_ARRAY = 9

export const CHAT_TEMPLATE_KEY = "tokenizer.chat_template"
export const MAX_CHAT_TEMPLATE_BYTES = 256 * 1024

const hybridQwen = new Set(["qwen3next", "qwen35", "qwen35moe"])

const unmodelledRecurrent = new Set([
  "mamba",
  "mamba2",
  "rwkv6",
  "rwkv6qwen2",
  "rwkv7",
  "arwkv7",
  "jamba",
  "falcon-h1",
  "plamo2",
  "granitehybrid",
  "lfm2",
  "lfm2moe",
  "nemotron_h",
  "nemotron_h_moe",
  "kimi-linear",
  "deepseek4",
  "bailingmoe3",
  "kimi-k3",
  "glm5-next",
  "qwen4exp",
  "minimax-01"
])

interface SwaArch {
  readonly period: number
  readonly defaultWindow: number
  readonly kvLayers: number
}

const swaArchitectures: ReadonlyMap<string, SwaArch> = new Map([
  ["gpt-oss", { period: 2, defaultWindow: 0, kvLayers: 0 }],
  ["gemma2", { period: 2, defaultWindow: 4096, kvLayers: 0 }],
  ["gemma3", { period: 6, defaultWindow: 0, kvLayers: 0 }],
  ["gemma3n", { period: 5, defaultWindow: 0, kvLayers: 20 }],
  ["cohere2", { period: 4, defaultWindow: 0, kvLayers: 0 }]
])

/** Bytes per element of llama.cpp KV cache types. */
export const BYTES_PER_ELEMENT: Readonly<Record<string, number>> = {
  f32: 4,
  f16: 2,
  bf16: 2,
  q8_0: 34 / 32,
  q4_0: 18 / 32,
  q4_1: 20 / 32,
  q5_0: 22 / 32,
  q5_1: 24 / 32,
  iq4_nl: 18 / 32
}

/** The per-model attention cache shape summed over KV layers. */
export interface Geometry {
  architecture: string
  blockCount: number
  fullKVHeads: number
  swaKVHeads: number
  /** 0 = none */
  slidingWindow: number
  keyLength: number
  valueLength: number
  swaKeyLength: number
  swaValueLength: number
  q8Compatible: boolean
  recurrentBytesPerSlot: number
  /** 0 = unknown */
  contextLength: number
  decisionType: string
}

/** A kept header value: a scalar (as a number, NaN for 64-bit ints past 2^53), a string, or a scalar array. */
export type GgufValue = number | string | ReadonlyArray<number>

/** One entry of a GGUF tensor table. */
export interface TensorInfo {
  readonly name: string
  readonly dims: ReadonlyArray<number>
  readonly type: number
}

/** A header that cannot be read. `nestedArray` is Go's `ErrNestedArray`: the file is not a model. */
export class GgufError extends Data.TaggedError("GgufError")<{
  readonly message: string
  readonly nestedArray: boolean
}> {}

/** Go's `ErrNestedArray` message. */
export const NESTED_ARRAY_MESSAGE = "GGUF arrays of arrays are not allowed"

const fail = (message: string): never => {
  throw new GgufError({ message, nestedArray: false })
}

const keptSuffixes = [
  ".block_count",
  ".context_length",
  ".embedding_length",
  ".attention.head_count",
  ".attention.head_count_kv",
  ".attention.key_length",
  ".attention.value_length",
  ".attention.sliding_window",
  ".attention.sliding_window_pattern",
  ".attention.key_length_mla",
  ".attention.value_length_mla",
  ".attention.key_length_swa",
  ".attention.value_length_swa",
  ".attention.shared_kv_layers",
  ".attention.recurrent_layers",
  ".full_attention_interval",
  ".nextn_predict_layers",
  ".ssm.conv_kernel",
  ".ssm.inner_size",
  ".ssm.state_size",
  ".ssm.group_count",
  ".decision.type"
]

const keepGeometryKey = (k: string): boolean => k === "general.architecture" || keptSuffixes.some((s) => k.endsWith(s))

const shardRe = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/

/** Maps any shard of a split model to shard 00001, which holds the metadata. */
export const metadataPath = (path: string): string => {
  const m = shardRe.exec(basename(path))
  if (m === null) return path
  return join(dirname(path), `${m[1]}-00001-of-${m[3]}.gguf`)
}

// --- byte sources ----------------------------------------------------------------

/** Where header bytes come from. */
export interface ByteSource {
  /** Reads up to `buf.length` bytes into `buf`; 0 at the end. */
  readonly read: (buf: Uint8Array) => number
  /** Steps over up to `n` bytes without reading them; returns how many. Sources without it are read through. */
  readonly skip?: (n: number) => number
}

/** A source over bytes in memory. */
export const bytesSource = (data: Uint8Array): ByteSource => {
  let pos = 0
  return {
    read: (buf) => {
      const n = Math.min(buf.length, data.length - pos)
      buf.set(data.subarray(pos, pos + n))
      pos += n
      return n
    },
    skip: (n) => {
      const k = Math.min(n, data.length - pos)
      pos += k
      return k
    }
  }
}

const BUFFER_SIZE = 1 << 20
const decoder = new TextDecoder("utf-8", { ignoreBOM: true })

/**
 * How a kept GGUF string becomes text: UTF-8, invalid bytes as U+FFFD, and a
 * leading BOM kept (Go keeps every byte). Anything compared with these strings
 * (the placement check's log names) is decoded the same way.
 */
export const decodeString = (b: Uint8Array): string => decoder.decode(b)

class Reader {
  private readonly buf = new Uint8Array(BUFFER_SIZE)
  private start = 0
  private end = 0
  work = 0
  kept = 0
  skipped = 0

  constructor(private readonly src: ByteSource) {}

  private fill(): boolean {
    if (this.start < this.end) return true
    this.start = 0
    this.end = this.src.read(this.buf)
    return this.end > 0
  }

  /** Fills `out` as far as the source allows; returns how many bytes arrived. */
  private readInto(out: Uint8Array): number {
    let got = 0
    while (got < out.length && this.fill()) {
      const n = Math.min(out.length - got, this.end - this.start)
      out.set(this.buf.subarray(this.start, this.start + n), got)
      this.start += n
      got += n
    }
    return got
  }

  /** io.ReadFull: EOF when nothing arrived, unexpected EOF when part did. */
  full(n: number): Uint8Array {
    const out = new Uint8Array(n)
    const got = this.readInto(out)
    if (got < n) fail(got === 0 ? "EOF" : "unexpected EOF")
    return out
  }

  /** A u32 from whatever bytes arrived, zero-padded (Go's ignored-error read). */
  u32Lenient(): number {
    const out = new Uint8Array(4)
    this.readInto(out)
    return new DataView(out.buffer).getUint32(0, true)
  }

  u32(): number {
    return new DataView(this.full(4).buffer).getUint32(0, true)
  }

  /** A u64 as a number: exact to 2^53, monotonic above, which is all the bounds need. */
  u64(): number {
    return Number(new DataView(this.full(8).buffer).getBigUint64(0, true))
  }

  /** Charges n bytes of what the header makes the gateway hold. */
  keep(n: number): void {
    this.kept += n
    if (this.kept > MAX_KEPT_BYTES) fail("GGUF header keeps too much")
  }

  spend(n: number): void {
    this.work += n
    if (this.work > MAX_PARSE_WORK) fail("GGUF header too large")
  }

  /** Steps over n bytes of the file. */
  skip(n: number): void {
    this.skipped += n
    if (this.skipped > MAX_SKIPPED_BYTES) fail("GGUF header too large")
    let left = n
    const buffered = Math.min(left, this.end - this.start)
    this.start += buffered
    left -= buffered
    if (left > 0 && this.src.skip !== undefined) {
      left -= this.src.skip(left)
    }
    while (left > 0 && this.fill()) {
      const k = Math.min(left, this.end - this.start)
      this.start += k
      left -= k
    }
    if (left > 0) fail("EOF")
  }

  /** A string: kept (decoded) when asked and within maxBytes, else stepped over. */
  str(keep: boolean, maxBytes: number): string | undefined {
    const n = this.u64()
    if (n > 2 ** 30) fail("implausible GGUF string")
    if (!keep || n > maxBytes) {
      this.skip(n)
      return undefined
    }
    this.keep(n)
    return decodeString(this.full(n))
  }

  /** One fixed-size value as a number. */
  scalar(t: number): number {
    const size = fixedSizes.get(t)
    if (size === undefined) return fail(`unknown GGUF type ${t}`)
    const b = this.full(size)
    const v = new DataView(b.buffer)
    switch (t) {
      case 0:
        return v.getUint8(0)
      case 1:
        return v.getInt8(0)
      case 2:
        return v.getUint16(0, true)
      case 3:
        return v.getInt16(0, true)
      case 4:
        return v.getUint32(0, true)
      case 5:
        return v.getInt32(0, true)
      case 6:
        return v.getFloat32(0, true)
      case 7:
        return v.getUint8(0) !== 0 ? 1 : 0
      case 10: {
        const x = v.getBigUint64(0, true)
        return x > 2n ** 53n ? NaN : Number(x)
      }
      case 11: {
        const x = v.getBigInt64(0, true)
        return x > 2n ** 53n || x < -(2n ** 53n) ? NaN : Number(x)
      }
      default:
        return v.getFloat64(0, true)
    }
  }

  value(t: number, keep: boolean, maxStr: number): GgufValue | undefined {
    if (t === GGUF_TYPE_STRING) return this.str(keep, maxStr)
    if (t === GGUF_TYPE_ARRAY) return this.array(keep)
    if (!fixedSizes.has(t)) return fail(`unknown GGUF type ${t}`)
    const v = this.scalar(t)
    return keep ? v : undefined
  }

  /** An array of scalars or strings. It never calls value: no input can make the stack grow. */
  array(keep: boolean): ReadonlyArray<number> | undefined {
    const et = this.u32()
    if (et === GGUF_TYPE_ARRAY) throw new GgufError({ message: NESTED_ARRAY_MESSAGE, nestedArray: true })
    const n = this.u64()
    this.spend(Math.min(n, MAX_PARSE_WORK + 1))
    const size = fixedSizes.get(et)
    if (size === undefined && et !== GGUF_TYPE_STRING) return fail(`unknown GGUF type ${et}`)
    if (size !== undefined) {
      if (keep && n <= MAX_KEPT_ARRAY_ELEMENTS) {
        const out: Array<number> = []
        for (let i = 0; i < n; i++) out.push(this.scalar(et))
        return out
      }
      this.skip(n * size)
      return undefined
    }
    for (let i = 0; i < n; i++) this.str(false, 0)
    return undefined
  }
}

const fixedSizes: ReadonlyMap<number, number> = new Map([
  [0, 1],
  [1, 1],
  [2, 2],
  [3, 2],
  [4, 4],
  [5, 4],
  [6, 4],
  [7, 1],
  [10, 8],
  [11, 8],
  [12, 8]
])

// --- header parsing --------------------------------------------------------------

export type KeepKey = (key: string) => boolean
export type MaxString = (key: string) => number

export interface ParsedHeader {
  readonly values: Map<string, GgufValue>
  readonly tensors: ReadonlyArray<TensorInfo>
}

const guard = <A>(f: () => A): A | GgufError => {
  try {
    return f()
  } catch (e) {
    if (e instanceof GgufError) return e
    throw e
  }
}

const parseKeyBlock = (g: Reader, keep: KeepKey, maxStr: MaxString) => {
  let magic = 0
  try {
    magic = g.u32()
  } catch {
    magic = 0
  }
  if (magic !== GGUF_MAGIC) fail("not a GGUF file")
  const version = g.u32Lenient()
  if (version !== 2 && version !== 3) fail(`unsupported GGUF version ${version}`)
  const tensorCount = g.u64()
  let count = 0
  try {
    count = g.u64()
  } catch {
    count = Infinity
  }
  if (count > MAX_KV_COUNT) fail("implausible GGUF key count")
  const values = new Map<string, GgufValue>()
  for (let i = 0; i < count; i++) {
    g.spend(1)
    const key = g.str(true, MAX_KEPT_STRING_BYTES) ?? ""
    const t = g.u32()
    const k = keep(key)
    const v = g.value(t, k, maxStr(key))
    if (k && v !== undefined) values.set(key, v)
  }
  return { values, tensorCount }
}

/**
 * Parses a header from a source: the keys `keep` selects (each kept string
 * bounded by `maxStr`) and, with `withTensors`, the tensor table.
 */
export const parseHeader = (
  src: ByteSource,
  keep: KeepKey,
  maxStr: MaxString,
  withTensors: boolean
): ParsedHeader | GgufError =>
  guard(() => {
    const g = new Reader(src)
    const { values, tensorCount } = parseKeyBlock(g, keep, maxStr)
    if (!withTensors) return { values, tensors: [] }
    if (tensorCount > MAX_TENSOR_COUNT) fail("implausible GGUF tensor count")
    // The header's count is a claim: the table grows as entries actually arrive.
    const tensors: Array<TensorInfo> = []
    for (let i = 0; i < tensorCount; i++) {
      g.spend(1)
      g.keep(TENSOR_ENTRY_BYTES)
      const name = g.str(true, 1024) ?? ""
      let nd = 0
      try {
        nd = g.u32()
      } catch {
        nd = Infinity
      }
      if (nd > 8) fail("implausible GGUF tensor dimensions")
      const dims: Array<number> = []
      for (let j = 0; j < nd; j++) dims.push(g.u64())
      const type = g.u32()
      g.u64() // offset
      tensors.push({ name, dims, type })
    }
    return { values, tensors }
  })

/** Go's syscall.Errno text for the errors a file open, read or stat can give (same on Linux and macOS). */
const errnoCommon: Readonly<Record<string, string>> = {
  ENOENT: "no such file or directory",
  EACCES: "permission denied",
  EPERM: "operation not permitted",
  EISDIR: "is a directory",
  ENOTDIR: "not a directory",
  ELOOP: "too many levels of symbolic links",
  EMFILE: "too many open files",
  ENFILE: "too many open files in system",
  EIO: "input/output error",
  ENAMETOOLONG: "file name too long",
  ENOSPC: "no space left on device",
  EBADF: "bad file descriptor",
  EAGAIN: "resource temporarily unavailable",
  EINTR: "interrupted system call",
  EINVAL: "invalid argument",
  ENOMEM: "cannot allocate memory",
  EROFS: "read-only file system",
  EDEADLK: "resource deadlock avoided",
  EFBIG: "file too large",
  ETXTBSY: "text file busy",
  ENOTSUP: "operation not supported"
}

/** The Errno texts that differ between Go's darwin and linux tables. */
const errnoPlatform: Readonly<Record<string, string>> =
  process.platform === "darwin"
    ? {
        ENXIO: "device not configured",
        ENODEV: "operation not supported by device",
        EBUSY: "resource busy",
        EOVERFLOW: "value too large to be stored in data type",
        ETIMEDOUT: "operation timed out",
        ESTALE: "stale NFS file handle",
        EOPNOTSUPP: "operation not supported on socket"
      }
    : {
        ENXIO: "no such device or address",
        ENODEV: "no such device",
        EBUSY: "device or resource busy",
        EOVERFLOW: "value too large for defined data type",
        ETIMEDOUT: "connection timed out",
        ESTALE: "stale file handle",
        EOPNOTSUPP: "operation not supported"
      }

const errnoText: Readonly<Record<string, string>> = { ...errnoCommon, ...errnoPlatform }

/** Go's *PathError text: "open /p: no such file or directory". */
export const pathError = (op: string, path: string, e: unknown): GgufError => {
  const code = typeof e === "object" && e !== null && "code" in e ? String(e.code) : ""
  const text = errnoText[code] ?? (e instanceof Error ? e.message : String(e))
  return new GgufError({ message: `${op} ${path}: ${text}`, nestedArray: false })
}

/** A file as a source: positioned reads, skips without reading. */
const fileSource = (fd: number, path: string): ByteSource => {
  let pos = 0
  const size = fstatSync(fd).size
  return {
    read: (buf) => {
      let n = 0
      try {
        n = readSync(fd, buf, 0, buf.length, pos)
      } catch (e) {
        throw pathError("read", path, e)
      }
      pos += n
      return n
    },
    skip: (n) => {
      const k = Math.max(0, Math.min(n, size - pos))
      pos += k
      return k
    }
  }
}

const readFile = (path: string, keep: KeepKey, maxStr: MaxString, withTensors: boolean): ParsedHeader | GgufError => {
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch (e) {
    return pathError("open", path, e)
  }
  try {
    return guard(() => parseHeader(fileSource(fd, path), keep, maxStr, withTensors))
  } finally {
    closeSync(fd)
  }
}

const boundedStrings: MaxString = () => MAX_KEPT_STRING_BYTES

/**
 * Reads the keys `keep` selects from this exact file (no shard remapping);
 * strings are bounded to 256 bytes. It never reads tensor data.
 */
export const readHeaderSync = (path: string, keep: KeepKey): Map<string, GgufValue> | GgufError => {
  const r = readFile(path, keep, boundedStrings, false)
  return r instanceof GgufError ? r : r.values
}

/** Reads the tensor table of this exact file: names, shapes and types, never tensor data. */
export const readTensorTableSync = (path: string): ReadonlyArray<TensorInfo> | GgufError => {
  const r = readFile(
    path,
    () => false,
    () => 0,
    true
  )
  return r instanceof GgufError ? r : r.tensors
}

/** Reads the geometry keys of a model (shard 00001 of a split one); undefined on any failure. */
export const readGeometrySync = (path: string): Geometry | undefined => {
  const r = readFile(metadataPath(path), keepGeometryKey, boundedStrings, false)
  return r instanceof GgufError ? undefined : geometryFromMetadata(r.values)
}

// --- geometry --------------------------------------------------------------------

type Metadata = ReadonlyMap<string, unknown>

const isNumber = (v: unknown): v is number => typeof v === "number"
const isIntegral = (f: number) => Number.isFinite(f) && Math.trunc(f) === f
const numberArray = (v: unknown): ReadonlyArray<number> | undefined =>
  Array.isArray(v) && v.every(isNumber) ? v : undefined

const bounded = (v: unknown, max: number): number => {
  if (!isNumber(v) || !isIntegral(v) || v <= 0 || v > max) return 0
  return v
}

/** [value, present, valid] */
const optionalInt = (v: unknown, lo: number, hi: number): [number, boolean, boolean] => {
  if (v === undefined || v === null) return [0, false, true]
  if (!isNumber(v) || !isIntegral(v) || v < lo || v > hi) return [0, true, false]
  return [v, true, true]
}

/** Per-layer ints from a scalar or a per-layer array: null when absent, undefined when malformed. */
const layerValues = (v: unknown, blocks: number): Array<number> | null | undefined => {
  if (v === undefined || v === null) return null
  const valid = (f: number) => isIntegral(f) && f >= 0 && f <= MAX_HEAD_COUNT
  const arr = numberArray(v)
  if (arr !== undefined) {
    if (arr.length !== blocks || !arr.every(valid)) return undefined
    return [...arr]
  }
  if (!isNumber(v) || !valid(v)) return undefined
  return Array.from({ length: blocks }, () => v)
}

const decisionTypeRe = /^[a-z0-9_-]{1,32}$/

/** kvGeometryFromMetadata: undefined when unknown or malformed. */
export const geometryFromMetadata = (values: Metadata): Geometry | undefined => {
  const archValue = values.get("general.architecture")
  const arch = typeof archValue === "string" ? archValue : ""
  if (arch === "" || unmodelledRecurrent.has(arch)) return undefined
  const get = (s: string) => values.get(`${arch}.${s}`)
  const blocks = bounded(get("block_count"), MAX_BLOCK_COUNT)
  if (blocks === 0) return undefined
  const headCounts = layerValues(get("attention.head_count"), blocks)
  const kvHeadCounts = layerValues(get("attention.head_count_kv"), blocks)
  if (headCounts === null || headCounts === undefined || kvHeadCounts === undefined) return undefined
  const headsFor = (l: number) => (kvHeadCounts !== null ? kvHeadCounts[l]! : headCounts[l]!)
  const embd = bounded(get("embedding_length"), MAX_TOKENS)
  const fallback = embd > 0 && headCounts[0]! > 0 ? Math.trunc(embd / headCounts[0]!) : 0
  let keyLen = bounded(get("attention.key_length"), MAX_HEAD_LENGTH)
  if (keyLen === 0) keyLen = fallback
  let valLen = bounded(get("attention.value_length"), MAX_HEAD_LENGTH)
  if (valLen === 0) valLen = fallback
  if (valLen === 0) valLen = keyLen
  if (keyLen === 0 || valLen === 0 || keyLen > MAX_HEAD_LENGTH) return undefined
  const kMLA = bounded(get("attention.key_length_mla"), MAX_HEAD_LENGTH)
  const vMLA = bounded(get("attention.value_length_mla"), MAX_HEAD_LENGTH)
  const mla = kMLA !== 0 && vMLA !== 0

  const gemma4 = arch === "gemma4"
  const isHybrid = hybridQwen.has(arch)
  const spec = swaArchitectures.get(arch)
  const period0 = spec?.period ?? 0
  let window = 0
  if (spec !== undefined || gemma4) {
    window = bounded(get("attention.sliding_window"), MAX_TOKENS)
    if (window === 0) window = spec?.defaultWindow ?? 0
  }
  let swaKey = keyLen
  let swaVal = valLen
  if (gemma4) {
    const sk = bounded(get("attention.key_length_swa"), MAX_HEAD_LENGTH)
    const sv = bounded(get("attention.value_length_swa"), MAX_HEAD_LENGTH)
    if (window === 0 || sk === 0 || sv === 0) return undefined
    swaKey = sk
    swaVal = sv
  }
  let nextn = 0
  if (isHybrid) {
    const [n, , ok] = optionalInt(get("nextn_predict_layers"), 0, blocks - 1)
    if (!ok) return undefined
    nextn = n
  }
  const attnLayers = blocks - nextn

  // Which layers are sliding-window.
  let isSWA: (l: number) => boolean
  const pattern = get("attention.sliding_window_pattern")
  if (gemma4) {
    const arr = numberArray(pattern)
    if (arr !== undefined) {
      if (arr.length !== blocks) return undefined
      isSWA = (l) => arr[l] !== 0
    } else {
      isSWA = () => false
    }
  } else if (window === 0) {
    isSWA = () => false
  } else {
    let period = period0
    if (isNumber(pattern) && isIntegral(pattern) && pattern >= 0 && pattern <= MAX_BLOCK_COUNT) period = pattern
    isSWA = (l) => period === 0 || (l + 1) % period !== 0
  }

  let kvLayers = attnLayers
  const specKV = spec?.kvLayers ?? 0
  if (specKV > 0 && specKV < kvLayers) kvLayers = specKV
  if (gemma4) {
    const [shared, , ok] = optionalInt(get("attention.shared_kv_layers"), 0, blocks)
    if (!ok || blocks - shared < 1) return undefined
    kvLayers = blocks - shared
  }

  let isRecurrent = (_l: number) => false
  let recurrentBytes = 0
  if (isHybrid) {
    let rec: (l: number) => boolean
    const mask = get("attention.recurrent_layers")
    if (mask !== undefined && mask !== null) {
      const arr = numberArray(mask)
      if (arr === undefined || arr.length !== blocks) return undefined
      rec = (l) => arr[l] !== 0
    } else {
      let [interval, present, ok] = optionalInt(get("full_attention_interval"), 1, MAX_BLOCK_COUNT)
      if (!ok) return undefined
      if (!present) interval = HYBRID_QWEN_FULL_ATTN_INTERVAL
      rec = (l) => (l + 1) % interval !== 0
    }
    const kernel = bounded(get("ssm.conv_kernel"), MAX_SSM_KERNEL)
    const inner = bounded(get("ssm.inner_size"), MAX_SSM_SIZE)
    const state = bounded(get("ssm.state_size"), MAX_SSM_SIZE)
    const [groups, present, ok] = optionalInt(get("ssm.group_count"), 0, MAX_SSM_SIZE)
    if (kernel === 0 || inner === 0 || state === 0 || !present || !ok) return undefined
    isRecurrent = (l) => l < attnLayers && rec(l)
    let n = 0
    for (let l = 0; l < attnLayers; l++) if (isRecurrent(l)) n++
    const conv = (kernel - 1) * (inner + 2 * groups * state)
    const st = state * inner
    recurrentBytes = n * (conv + st) * RECURRENT_STATE_BYTES
  }

  const g: Geometry = {
    architecture: arch,
    blockCount: blocks,
    fullKVHeads: 0,
    swaKVHeads: 0,
    slidingWindow: window,
    keyLength: keyLen,
    valueLength: valLen,
    swaKeyLength: swaKey,
    swaValueLength: swaVal,
    q8Compatible: true,
    recurrentBytesPerSlot: recurrentBytes,
    contextLength: bounded(get("context_length"), MAX_TOKENS),
    decisionType: ""
  }
  let anySWA = false
  for (let l = 0; l < blocks; l++) if (isSWA(l)) anySWA = true
  for (let l = 0; l < kvLayers; l++) {
    const h = headsFor(l)
    if (h <= 0 || isRecurrent(l)) continue
    if (isSWA(l)) g.swaKVHeads += h
    else g.fullKVHeads += h
  }
  const dims = [keyLen, valLen]
  if (anySWA) dims.push(swaKey, swaVal)
  if (mla) dims.push(kMLA, vMLA)
  g.q8Compatible = dims.every((d) => d % Q8_BLOCK_SIZE === 0)
  const dt = get("decision.type")
  if (typeof dt === "string" && decisionTypeRe.test(dt)) {
    g.decisionType = dt
    g.fullKVHeads = 0
    g.swaKVHeads = 0
    g.recurrentBytesPerSlot = 0
  }
  if (mla) {
    g.valueLength = 0
    g.swaValueLength = 0
  }
  return g
}

const padCells = (n: number) => Math.trunc((n + KV_CELL_PADDING - 1) / KV_CELL_PADDING) * KV_CELL_PADDING

/** kvCacheBytes: total context split across slots, padded. */
export const kvCacheBytes = (g: Geometry, ctxTokens: number, slots: number, typeK: string, typeV: string): number => {
  const bk = BYTES_PER_ELEMENT[typeK] ?? 0
  const bv = BYTES_PER_ELEMENT[typeV] ?? 0
  const s = Math.max(1, slots)
  const cells = padCells(Math.trunc(padCells(ctxTokens) / s))
  const full = s * cells * g.fullKVHeads * (g.keyLength * bk + g.valueLength * bv)
  const swaCells = g.slidingWindow !== 0 ? padCells(Math.min(cells, g.slidingWindow + SWA_UBATCH_TOKENS)) : 0
  const swa = s * swaCells * g.swaKVHeads * (g.swaKeyLength * bk + g.swaValueLength * bv)
  return Math.ceil(full + swa + s * g.recurrentBytesPerSlot)
}

// --- capabilities ----------------------------------------------------------------

/** What a GGUF header says about a model's capabilities. */
export interface CapabilityHeader {
  readonly architecture: string
  /** 0 = unknown */
  readonly contextLength: number
  readonly poolingType: number | undefined
  readonly expertCount: number
  /** The default and named variants, joined with newlines. */
  readonly chatTemplate: string
  readonly decisionType: string
  readonly hasVisionEncoder: boolean
  readonly hasAudioEncoder: boolean
}

const isTemplateKey = (k: string) => k === CHAT_TEMPLATE_KEY || k.startsWith(`${CHAT_TEMPLATE_KEY}.`)

/** Capabilities from a model's header (shard 00001 of a split one); undefined on any failure. */
export const readCapabilityHeaderSync = (path: string): CapabilityHeader | undefined => {
  const r = readFile(
    metadataPath(path),
    (k) =>
      k === "general.architecture" ||
      isTemplateKey(k) ||
      k.endsWith(".context_length") ||
      k.endsWith(".pooling_type") ||
      k.endsWith(".expert_count") ||
      k.endsWith(".decision.type") ||
      k === "clip.has_vision_encoder" ||
      k === "clip.has_audio_encoder",
    (k) => (k.startsWith(CHAT_TEMPLATE_KEY) ? MAX_CHAT_TEMPLATE_BYTES : MAX_KEPT_STRING_BYTES),
    false
  )
  if (r instanceof GgufError) return undefined
  return capabilityHeaderFromValues(r.values)
}

/** The capability fields of already-read header values. */
export const capabilityHeaderFromValues = (values: Metadata): CapabilityHeader => {
  const archValue = values.get("general.architecture")
  const architecture = typeof archValue === "string" ? archValue : ""
  let contextLength = 0
  let poolingType: number | undefined
  let expertCount = 0
  let decisionType = ""
  if (architecture !== "") {
    contextLength = bounded(values.get(`${architecture}.context_length`), MAX_TOKENS)
    const p = values.get(`${architecture}.pooling_type`)
    if (isNumber(p) && isIntegral(p)) poolingType = p
    const e = values.get(`${architecture}.expert_count`)
    if (isNumber(e) && isIntegral(e) && e > 0) expertCount = e
    const d = values.get(`${architecture}.decision.type`)
    if (typeof d === "string" && decisionTypeRe.test(d)) decisionType = d
  }
  const templates: Array<string> = []
  for (const k of [...values.keys()].sort(compareBytes)) {
    const s = values.get(k)
    if (typeof s === "string" && s !== "" && isTemplateKey(k)) templates.push(s)
  }
  return {
    architecture,
    contextLength,
    poolingType,
    expertCount,
    chatTemplate: templates.join("\n"),
    decisionType,
    hasVisionEncoder: values.get("clip.has_vision_encoder") === 1,
    hasAudioEncoder: values.get("clip.has_audio_encoder") === 1
  }
}

/** Go's sort.Strings: byte order, which for UTF-8 is code point order. */
const compareBytes = (a: string, b: string): number => {
  const x = [...a]
  const y = [...b]
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!
    if (d !== 0) return d
  }
  return x.length - y.length
}

// --- Effect API ------------------------------------------------------------------

/** {@link readHeaderSync} as an Effect. */
export const readHeader = Effect.fn("gguf.readHeader")(function* (path: string, keep: KeepKey) {
  const r = readHeaderSync(path, keep)
  if (r instanceof GgufError) return yield* r
  return r
})

/** {@link readTensorTableSync} as an Effect. */
export const readTensorTable = Effect.fn("gguf.readTensorTable")(function* (path: string) {
  const r = readTensorTableSync(path)
  if (r instanceof GgufError) return yield* r
  return r
})

/** {@link readGeometrySync} as an Effect: undefined on any failure, like Go. */
export const readGeometry = Effect.fn("gguf.readGeometry")(function* (path: string) {
  return readGeometrySync(path)
})

/** {@link readCapabilityHeaderSync} as an Effect: undefined on any failure, like Go. */
export const readCapabilityHeader = Effect.fn("gguf.readCapabilityHeader")(function* (path: string) {
  return readCapabilityHeaderSync(path)
})
