// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { dlopen, ptr, read, type Pointer } from "bun:ffi"
import { lstatSync } from "node:fs"

// Windows x64. Inspect the actual owner and DACL, never the synthesized POSIX uid or mode.
const load = () => {
  const adv = dlopen("advapi32.dll", {
    GetNamedSecurityInfoW: { args: ["ptr", "u32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
    GetTokenInformation: { args: ["ptr", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    GetAce: { args: ["ptr", "u32", "ptr"], returns: "i32" },
    EqualSid: { args: ["ptr", "ptr"], returns: "i32" },
    IsWellKnownSid: { args: ["ptr", "u32"], returns: "i32" }
  }).symbols
  const kernel = dlopen("kernel32.dll", { LocalFree: { args: ["ptr"], returns: "ptr" } }).symbols
  const token = Buffer.alloc(256)
  // GetCurrentProcessToken pseudo handle, TokenUser.
  if (!adv.GetTokenInformation(-4 as Pointer, 1, token, token.length, Buffer.alloc(4)))
    throw Error("Cannot read Windows user SID")
  return { adv, kernel, token }
}
let api: ReturnType<typeof load> | undefined

/** Only the calling user, SYSTEM and local Administrators may have access. */
export function privatePath(path: string): boolean {
  try {
    if (lstatSync(path).isSymbolicLink()) return false
    const { adv, kernel, token } = (api ??= load())
    const user = read.ptr(ptr(token), 0) as Pointer
    const trusted = (sid: Pointer) =>
      !!(adv.EqualSid(sid, user) || adv.IsWellKnownSid(sid, 22) || adv.IsWellKnownSid(sid, 26))
    const owner = Buffer.alloc(8),
      acl = Buffer.alloc(8),
      descriptor = Buffer.alloc(8)
    const addr = (buf: Buffer) => read.ptr(ptr(buf), 0) as Pointer
    // SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION
    if (adv.GetNamedSecurityInfoW(Buffer.from(path + "\0", "utf16le"), 1, 5, owner, null, acl, null, descriptor))
      return false
    try {
      const dacl = addr(acl)
      if (!dacl || !addr(owner) || !trusted(addr(owner))) return false
      const ace = Buffer.alloc(8)
      const count = read.u16(dacl, 4)
      for (let i = 0; i < count; i++) {
        if (!adv.GetAce(dacl, i, ace)) return false
        const entry = addr(ace)
        const kind = read.u8(entry, 0)
        if (kind === 1) continue // ACCESS_DENIED_ACE
        if (kind !== 0 || !trusted((entry + 8) as Pointer)) return false
      }
      return true
    } finally {
      kernel.LocalFree(addr(descriptor))
    }
  } catch {
    return false
  }
}
