// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Byte counts as people read them (internal/memory/gib.go). */
import { goFixed1 } from "../obs/read.ts"
import { GIB } from "./estimate.ts"

/** A byte count in GiB to one decimal, or "an unknown amount" when it is not known (negative). */
export const gibText = (v: number): string => (v < 0 ? "an unknown amount" : `${goFixed1(v / GIB)} GiB`)

const UNITS = ["KiB", "MiB", "GiB"] as const

/**
 * The size of a file or a download: GiB, MiB or KiB to one decimal, else "N bytes". The unit is
 * picked after rounding, so a size that rounds to 1024.0 of one unit says 1.0 of the next.
 * {@link sizeText} is for a limit.
 */
export const bytesText = (n: number): string => {
  if (n < 1024) return `${n} bytes`
  let v = n / 1024
  let u = 0
  while (u < UNITS.length - 1 && (v >= 1024 || goFixed1(v) === "1024.0")) {
    v /= 1024
    u++
  }
  return `${goFixed1(v)} ${UNITS[u]}`
}

/** A limit in MiB when it is whole MiB, else in bytes. */
export const sizeText = (n: number): string => (n % 2 ** 20 === 0 ? `${n / 2 ** 20} MiB` : `${n} bytes`)
