// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later

/** RFC 3339 in UTC, to the second. */
export const rfc3339 = (time: Date | number): string => new Date(time).toISOString().replace(/\.\d+Z$/, "Z")

const pad = (n: number, width = 2) => String(Math.trunc(Math.abs(n))).padStart(width, "0")

/** RFC 3339 to the second, with this computer's UTC offset. */
export const rfc3339Local = (ms: number): string => {
  const d = new Date(ms)
  const offset = -d.getTimezoneOffset()
  const zone = offset === 0 ? "Z" : `${offset < 0 ? "-" : "+"}${pad(offset / 60)}:${pad(offset % 60)}`
  const date = `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  return `${date}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${zone}`
}

const RFC3339 = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

/** An RFC 3339 time as milliseconds, or undefined when it doesn't parse. */
export const parseRFC3339 = (s: string): number | undefined => {
  const m = RFC3339.exec(s)
  if (m === null) return undefined
  const fraction = m[2] === undefined ? "" : m[2].slice(0, 4)
  const t = Date.parse(`${m[1]}${fraction}${m[3]}`)
  return Number.isNaN(t) ? undefined : t
}
