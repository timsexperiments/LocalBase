// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { dlopen } from "bun:ffi"

const kernel = () =>
  dlopen("kernel32.dll", {
    CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
    SetInformationJobObject: { args: ["ptr", "u32", "ptr", "u32"], returns: "i32" },
    AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "i32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
    CloseHandle: { args: ["ptr"], returns: "i32" }
  }).symbols
let api: ReturnType<typeof kernel> | undefined

/** The gateway owns the sole handle. Closing it, including on crash, stops the entire backend tree. */
export function supervise(pid: number): () => void {
  const k = (api ??= kernel())
  const job = k.CreateJobObjectW(null, null)
  if (!job) throw Error("Cannot create a Windows backend job")
  let closed = false
  const close = () => {
    if (!closed) {
      closed = true
      k.CloseHandle(job)
    }
  }
  try {
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on x64. BasicLimitInformation.LimitFlags at byte 16.
    const limits = Buffer.alloc(144)
    limits.writeUInt32LE(0x2000, 16) // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (!k.SetInformationJobObject(job, 9, limits, limits.length)) throw Error("Cannot set Windows backend job limits")
    const child = k.OpenProcess(0x101, 0, pid) // PROCESS_SET_QUOTA | PROCESS_TERMINATE
    if (!child) throw Error("Cannot open Windows backend process")
    try {
      if (!k.AssignProcessToJobObject(job, child)) throw Error("Cannot supervise Windows backend process")
    } finally {
      k.CloseHandle(child)
    }
    return close
  } catch (error) {
    close()
    throw error
  }
}
