// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { dlopen } from "bun:ffi"

const load = () =>
  dlopen("iphlpapi.dll", {
    GetExtendedTcpTable: { args: ["ptr", "ptr", "i32", "u32", "u32", "u32"], returns: "u32" }
  }).symbols
let api: ReturnType<typeof load> | undefined

/** Match the backend's listening socket only. Ports are in network order, PIDs in host order. */
export function windowsListeners(port: number): number[] {
  const pids = new Set<number>()
  const { GetExtendedTcpTable } = (api ??= load())
  // AF_INET and AF_INET6, with MIB_TCP[6]ROW_OWNER_PID layout offsets.
  for (const [family, stride, localPort] of [
    [2, 24, 8],
    [23, 56, 20]
  ] as const) {
    const size = Buffer.alloc(4)
    let table = Buffer.alloc(4096)
    for (let retry = 0; retry < 3; retry++) {
      size.writeUInt32LE(table.length)
      const status = GetExtendedTcpTable(table, size, 0, family, 3, 0) // TCP_TABLE_OWNER_PID_LISTENER
      if (status === 122) {
        table = Buffer.alloc(size.readUInt32LE())
        continue
      }
      if (status !== 0) break
      const count = table.readUInt32LE()
      for (let i = 0; i < count; i++) {
        const offset = 4 + i * stride
        if (table.readUInt16BE(offset + localPort) === port) pids.add(table.readUInt32LE(offset + stride - 4))
      }
      break
    }
  }
  return [...pids]
}
