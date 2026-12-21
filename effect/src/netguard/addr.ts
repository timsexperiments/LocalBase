// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * IP addresses as bytes, read the way Go's net/netip reads them: what netguard and netlimit judge
 * addresses with.
 */

/** An address: 4 bytes for IPv4, 16 for IPv6. */
export type Addr = Uint8Array

const DEC_OCTET = /^(0|[1-9][0-9]{0,2})$/

/** Dotted decimal IPv4, no leading zeros (netip.ParseAddr). */
export const parseIPv4 = (s: string): Addr | undefined => {
  const parts = s.split(".")
  if (parts.length !== 4) return undefined
  const out = new Uint8Array(4)
  for (let i = 0; i < 4; i++) {
    const p = parts[i] ?? ""
    if (!DEC_OCTET.test(p)) return undefined
    const n = Number(p)
    if (n > 255) return undefined
    out[i] = n
  }
  return out
}

const HEXTET = /^[0-9a-fA-F]{1,4}$/

/** IPv6 without a zone, with an optional trailing dotted IPv4. */
const parseIPv6 = (s: string): Addr | undefined => {
  if (s.length === 0) return undefined
  const halves = s.split("::")
  if (halves.length > 2) return undefined
  const groups = (part: string): Array<number> | undefined => {
    if (part === "") return []
    const out: Array<number> = []
    const items = part.split(":")
    for (let i = 0; i < items.length; i++) {
      const item = items[i] ?? ""
      if (i === items.length - 1 && item.includes(".")) {
        const v4 = parseIPv4(item)
        if (v4 === undefined) return undefined
        out.push(((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0))
        continue
      }
      if (!HEXTET.test(item)) return undefined
      out.push(parseInt(item, 16))
    }
    return out
  }
  const head = groups(halves[0] ?? "")
  const tail = halves.length === 2 ? groups(halves[1] ?? "") : []
  if (head === undefined || tail === undefined) return undefined
  let all: Array<number>
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length
    if (fill < 1) return undefined
    all = [...head, ...new Array<number>(fill).fill(0), ...tail]
  } else {
    all = head
  }
  if (all.length !== 8) return undefined
  const out = new Uint8Array(16)
  all.forEach((g, i) => {
    out[2 * i] = g >> 8
    out[2 * i + 1] = g & 0xff
  })
  return out
}

/** netip.ParseAddr: an IPv4 or IPv6 address; an IPv6 one may carry a %zone, which is dropped. */
export const parseAddr = (s: string): Addr | undefined => {
  if (s.includes(":")) {
    const pct = s.indexOf("%")
    if (pct === 0 || pct === s.length - 1) return undefined
    return parseIPv6(pct > 0 ? s.slice(0, pct) : s)
  }
  return parseIPv4(s)
}

/** An IPv4-mapped IPv6 address as the IPv4 address it carries (netip.Addr.Unmap). */
export const unmap = (a: Addr): Addr => {
  if (a.length === 16 && a.subarray(0, 10).every((b) => b === 0) && a[10] === 0xff && a[11] === 0xff) {
    return a.slice(12)
  }
  return a
}

export interface Prefix {
  readonly addr: Addr
  readonly bits: number
}

export const parsePrefix = (s: string): Prefix => {
  const [a, b] = s.split("/")
  const addr = parseAddr(a ?? "")
  const bits = Number(b)
  if (addr === undefined || !Number.isInteger(bits)) throw new Error(`bad prefix ${s}`)
  return { addr, bits }
}

/** Whether a holds the prefix: same family, same leading bits. */
export const contains = (p: Prefix, a: Addr): boolean => {
  if (p.addr.length !== a.length) return false
  for (let bit = 0; bit < p.bits; bit += 8) {
    const left = p.bits - bit
    const mask = left >= 8 ? 0xff : (0xff << (8 - left)) & 0xff
    const i = bit / 8
    if (((p.addr[i] ?? 0) & mask) !== ((a[i] ?? 0) & mask)) return false
  }
  return true
}

/** net.IP.IsLoopback: 127.0.0.0/8, ::1, and either as IPv4-mapped. */
export const isLoopback = (a: Addr): boolean => {
  const u = unmap(a)
  if (u.length === 4) return u[0] === 127
  return u.subarray(0, 15).every((b) => b === 0) && u[15] === 1
}

/** The form net.IP.String writes: dotted IPv4, or the shortest IPv6. */
export const format = (a: Addr): string => {
  if (a.length === 4) return Array.from(a).join(".")
  const groups: Array<number> = []
  for (let i = 0; i < 16; i += 2) groups.push(((a[i] ?? 0) << 8) | (a[i + 1] ?? 0))
  // the longest run of two or more zero groups becomes "::"
  let bestStart = -1
  let bestLen = 1
  for (let i = 0; i < 8;) {
    if (groups[i] !== 0) {
      i++
      continue
    }
    let j = i
    while (j < 8 && groups[j] === 0) j++
    if (j - i > bestLen) {
      bestStart = i
      bestLen = j - i
    }
    i = j
  }
  const hex = (g: Array<number>) => g.map((n) => n.toString(16)).join(":")
  if (bestStart < 0) return hex(groups)
  return `${hex(groups.slice(0, bestStart))}::${hex(groups.slice(bestStart + bestLen))}`
}
