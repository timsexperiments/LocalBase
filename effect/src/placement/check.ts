// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The startup placement check (DESIGN §20.5, §20.8 item 4): llama-server's own
 * output is compared with the plan, and a difference fails the start. The
 * output is matched as bytes (latin1, one char per byte); only the expert
 * tensor names it reports are decoded, the way the GGUF reader decodes the
 * plan's names, so both sides compare as Go's raw bytes do.
 */
import { decodeString } from "../gguf/gguf.ts"
import { DISCRETE, expertRe, PlacementError, UNIFIED, type Plan } from "./placement.ts"

// Go's RE2 \s is [\t\n\f\r ] and \S its complement; JavaScript's would also take 0x85 and 0xA0.
const overrideRe = /tensor ([^\t\n\f\r ]+) \([^\n]*?\) buffer type overridden to ([^\t\n\f\r ]+)/g
const offloadedRe = /offloaded (\d+)\/(\d+) layers to GPU/g
const computeRe = /CUDA0 compute buffer size =[\t\n\f\r ]*([0-9.]+) MiB/g

const MIB = 2 ** 20
/** Allowed over the planned workspace: 10% or 64 MiB, whichever is larger. */
const WORKSPACE_SLACK = 64 * MIB

const mismatch = (message: string) =>
  new PlacementError({
    code: "placement_mismatch",
    message: "The model's placement on this device differs from the plan, so it was stopped: " + message
  })

/** Go's strconv.Atoi / ParseFloat with the error ignored: 0 when it does not parse. */
const parseNumber = (s: string) => {
  const n = Number(s)
  return Number.isFinite(n) ? n : 0
}

/** A log name (one char per byte) as text, decoded the way the GGUF reader decodes tensor names. */
const asName = (s: string) => decodeString(Buffer.from(s, "latin1"))

const asText = (log: Uint8Array | string) => (typeof log === "string" ? log : Buffer.from(log).toString("latin1"))

const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** Validates a backend's startup output against its plan: undefined when it matches. */
export const check = (log: Uint8Array | string, p: Plan): PlacementError | undefined => {
  if (p.platform === UNIFIED && p.args.length === 0) return undefined // nothing was placed
  const text = asText(log)
  // Layers: the last offload report is the real load.
  const offloads = [...text.matchAll(offloadedRe)]
  const last = offloads.at(-1)
  if (last !== undefined) {
    const got = parseNumber(last[1]!)
    if (got !== p.gpuLayers) {
      return mismatch(`${got} of ${last[2]} layers were offloaded to the GPU, but the plan has ${p.gpuLayers}.`)
    }
  } else if (p.gpuLayers > 0) {
    // A build given layers must report them. A plan of none has nothing to report:
    // a CPU-only build prints no such line at all.
    return mismatch("the backend did not report how many layers it offloaded.")
  }

  // Experts: exactly the planned set in host memory.
  const want = new Set(p.hostExperts)
  const host = new Set<string>()
  const device = new Map<string, string>()
  for (const m of text.matchAll(overrideRe)) {
    const name = asName(m[1]!)
    const buft = m[2]!
    if (!expertRe.test(name)) continue
    if (buft.startsWith("CPU") || buft === "CUDA_Host") {
      host.add(name)
      device.delete(name)
    } else {
      device.set(name, buft)
      host.delete(name)
    }
  }
  const onDevice: Array<string> = []
  const missing: Array<string> = []
  const extra: Array<string> = []
  for (const n of want) {
    const on = device.get(n)
    if (on !== undefined && on !== "") onDevice.push(`${n} on ${on}`)
    else if (!host.has(n)) missing.push(n)
  }
  for (const n of host) if (!want.has(n)) extra.push(n)
  onDevice.sort(byCodePoint)
  missing.sort(byCodePoint)
  extra.sort(byCodePoint)
  if (onDevice.length > 0) {
    return mismatch(`expert tensors planned for system memory were loaded on the GPU: ${list(onDevice)}.`)
  }
  if (missing.length > 0) {
    return mismatch(`expert tensors planned for system memory were not placed there: ${list(missing)}.`)
  }
  if (extra.length > 0) {
    return mismatch(`expert tensors outside the plan were placed in system memory: ${list(extra)}.`)
  }

  // Workspace: the GPU compute buffer within the planned allowance.
  if (p.platform === DISCRETE && p.gpuLayers > 0) {
    const reports = [...text.matchAll(computeRe)]
    const lastReport = reports.at(-1)
    if (lastReport !== undefined) {
      const mibs = parseNumber(lastReport[1]!)
      const got = Math.trunc(mibs * MIB)
      const allowed = p.workspaceBytes + Math.max(Math.trunc(p.workspaceBytes / 10), WORKSPACE_SLACK)
      if (got > allowed) {
        return mismatch(
          `the GPU compute buffer is ${formatRounded(mibs)} MiB, but the plan allows ${Math.floor(allowed / MIB)} MiB (a ${Math.floor(p.workspaceBytes / MIB)} MiB workspace plus a margin).`
        )
      }
    }
  }
  return undefined
}

const list = (xs: ReadonlyArray<string>) =>
  xs.length > 6 ? `${xs.slice(0, 6).join(", ")} and ${xs.length - 6} more` : xs.join(", ")

/** The tail of a log for an error report, with each run of invalid UTF-8 replaced by one U+FFFD. */
export const lastLines = (log: Uint8Array, n: number): string => {
  let end = log.length
  while (end > 0 && log[end - 1] === 0x0a) end--
  const body = log.subarray(0, end)
  let start = 0
  let seen = 0
  for (let i = body.length - 1; i >= 0; i--) {
    if (body[i] === 0x0a && ++seen === n) {
      start = i + 1
      break
    }
  }
  if (n <= 0) start = body.length
  return toValidUTF8(body.subarray(start))
}

/** Go's strings.ToValidUTF8(s, "�"). */
export const toValidUTF8 = (b: Uint8Array): string => {
  const out: Array<string> = []
  let valid = 0 // start of the current valid run
  let i = 0
  let inInvalid = false
  const flushValid = (to: number) => {
    if (to > valid) out.push(Buffer.from(b.subarray(valid, to)).toString("utf8"))
  }
  while (i < b.length) {
    const size = runeSize(b, i)
    if (size > 0) {
      if (inInvalid) {
        out.push("�")
        inInvalid = false
        valid = i
      }
      i += size
    } else {
      if (!inInvalid) {
        flushValid(i)
        inInvalid = true
      }
      i++
    }
  }
  if (inInvalid) out.push("�")
  else flushValid(b.length)
  return out.join("")
}

/** The length of the valid UTF-8 sequence at i (Go's utf8.DecodeRune rules), or 0 when invalid. */
const runeSize = (b: Uint8Array, i: number): number => {
  const c0 = b[i]!
  if (c0 < 0x80) return 1
  const cont = (k: number, lo = 0x80, hi = 0xbf) => {
    const c = b[i + k]
    return c !== undefined && c >= lo && c <= hi
  }
  if (c0 >= 0xc2 && c0 <= 0xdf) return cont(1) ? 2 : 0
  if (c0 === 0xe0) return cont(1, 0xa0) && cont(2) ? 3 : 0
  if ((c0 >= 0xe1 && c0 <= 0xec) || c0 === 0xee || c0 === 0xef) return cont(1) && cont(2) ? 3 : 0
  if (c0 === 0xed) return cont(1, 0x80, 0x9f) && cont(2) ? 3 : 0
  if (c0 === 0xf0) return cont(1, 0x90) && cont(2) && cont(3) ? 4 : 0
  if (c0 >= 0xf1 && c0 <= 0xf3) return cont(1) && cont(2) && cont(3) ? 4 : 0
  if (c0 === 0xf4) return cont(1, 0x80, 0x8f) && cont(2) && cont(3) ? 4 : 0
  return 0
}

/** Go's %.0f: to the nearest integer, exact ties to even. */
const formatRounded = (x: number): string => {
  const f = Math.floor(x)
  const d = x - f
  const n = d > 0.5 || (d === 0.5 && f % 2 !== 0) ? f + 1 : f
  return String(n)
}
