// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The process's open file limit (Go's syscall.Getrlimit(RLIMIT_NOFILE)), which caps the connection limits. */
import { dlopen, FFIType, ptr } from "bun:ffi"

const RLIMIT_NOFILE: Partial<Record<NodeJS.Platform, number>> = { darwin: 8, linux: 7 }
const LIBC: Partial<Record<NodeJS.Platform, string>> = { darwin: "libc.dylib", linux: "libc.so.6" }

/**
 * The soft limit on open files, or undefined when it can't be read (Go skips the cap then). An
 * unlimited soft limit is larger than any cap, as Go's uint64 is.
 */
export const openFileLimit = (): number | undefined => {
  const resource = RLIMIT_NOFILE[process.platform]
  const name = LIBC[process.platform]
  if (resource === undefined || name === undefined) return undefined
  try {
    const lib = dlopen(name, { getrlimit: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 } })
    try {
      const limits = new BigUint64Array(2) // struct rlimit { rlim_cur, rlim_max }
      if (lib.symbols.getrlimit(resource, ptr(limits)) !== 0) return undefined
      const cur = limits[0] ?? 0n
      return cur > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(cur)
    } finally {
      lib.close()
    }
  } catch {
    return undefined
  }
}
