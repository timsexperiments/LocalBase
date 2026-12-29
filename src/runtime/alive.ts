// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Whether the process that wrote a record still runs. Its id alone doesn't say: another program can have it since. */
import { dlopen, ptr } from "bun:ffi"
import * as fs from "node:fs"
import { linuxStat } from "./survivors.ts"

/**
 * 1 present, 0 absent, -1 unknown (EPERM). The pid is cut to kill(2)'s 32-bit pid_t first; process.kill
 * refuses a pid outside that range instead of asking.
 */
export const presence = (pid: number): 1 | 0 | -1 => {
  try {
    process.kill(pid | 0, 0)
    return 1
  } catch (e) {
    return e instanceof Error && "code" in e && e.code === "ESRCH" ? 0 : -1
  }
}

const libc =
  process.platform === "darwin"
    ? dlopen("libc.dylib", { sysctl: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "u64"], returns: "i32" } }).symbols
    : undefined

/** struct kinfo_proc, which begins with the time the process started, in seconds and microseconds. */
const KINFO_PROC_BYTES = 648

/** CTL_KERN, KERN_PROC, KERN_PROC_PID: what ps reads, for any user's process, without the cost of running ps. */
const darwinStart = (pid: number): string => {
  const name = new Int32Array([1, 14, 1, pid])
  const info = new DataView(new ArrayBuffer(KINFO_PROC_BYTES))
  const size = new BigUint64Array([BigInt(KINFO_PROC_BYTES)])
  if (libc?.sysctl(ptr(name), 4, ptr(info), ptr(size), null, 0) !== 0 || size[0] !== BigInt(KINFO_PROC_BYTES)) return ""
  return `${info.getBigInt64(0, true)}.${info.getInt32(8, true)}`
}

/** Linux counts a start from boot, and a container has process ids of its own. */
const linuxStart = (pid: number): string => {
  const start = linuxStat(pid)?.start
  try {
    return start === undefined ? "" : `${start} ${fs.readlinkSync("/proc/self/ns/pid")}`
  } catch {
    return ""
  }
}

/** When a process started, in a form that only {@link stillRuns} reads, or "" if this system doesn't say. */
export const processStart = (pid: number): string =>
  process.platform === "darwin" ? darwinStart(pid) : process.platform === "linux" ? linuxStart(pid) : ""

/** Whether the process with this id is there and started then. What can't be told counts as running. */
export const stillRuns = (pid: number, start: string): boolean => {
  if (presence(pid) === 0) return false
  const now = start === "" ? "" : processStart(pid)
  if (now === "" || now === start) return true
  const [boot, , container] = start.split(" ")
  const [bootNow, , containerNow] = now.split(" ")
  // The other container may run still, and its process ids say nothing here.
  return process.platform === "linux" && boot === bootNow && container !== containerNow
}
