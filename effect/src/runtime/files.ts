// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Small file helpers (internal/runtime/files.go). */
import { statSync } from "node:fs"

/** An existing regular file (symlinks followed). */
export const fileExists = (path: string): boolean => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** A file's size, or 0. */
export const fileSize = (path: string): number => {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/** Go's strconv.Atoi: an optional sign and decimal digits, within 64 bits; undefined otherwise. */
export const atoi = (s: string): number | undefined => {
  if (!/^[+-]?\d+$/.test(s)) return undefined
  const n = Number(s)
  return Number.isSafeInteger(n) ? n : undefined
}

/** Go's sort.Strings order: UTF-8 bytes, which for these strings is UTF-16 code unit order. */
export const byteOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
