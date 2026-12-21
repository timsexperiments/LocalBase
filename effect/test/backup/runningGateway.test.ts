// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What restore says about a gateway running on the root (running_gateway_test.go). */
import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { stage } from "../../src/backup/backup.ts"
import { lockAs } from "../../src/root/lock.ts"
import { init } from "../../src/root/root.ts"
import { cleanUpAfterAll, create, newRoot, ok, result, tempDir, testEnv, text } from "./helpers.ts"

cleanUpAfterAll()

const NOTE = " This is the default root, the one your installed LocalBase uses."

const service = (pid: number, path: string, note: string) =>
  `A gateway (pid ${pid}) is running on ${path}.${note} Stop it first: local-base --root '${path}' stop. That also disables the service, until you run: local-base --root '${path}' start`

const foreground = (pid: number, path: string, note: string) =>
  `A gateway (pid ${pid}) started with local-base serve is running on ${path}.${note} Stop it where it is running, with Ctrl-C or by ending that process. The service commands don't control it.`

// `stop` only controls the service, and refuses a gateway started with serve, so naming it there would send
// someone to a command that fails. Every command names the root it was given.
describe("a running gateway is named for what stops it", () => {
  for (const [name, defaultRoot, serviceId, want, note] of [
    ["another root, the service", false, "com.localbase.gateway.test", service, ""],
    ["the default root, the service", true, "com.localbase.gateway.test", service, NOTE],
    ["another root, in the foreground", false, "", foreground, ""],
    ["the default root, in the foreground", true, "", foreground, NOTE]
  ] as const) {
    test(name, async () => {
      const { r: src } = await newRoot(tempDir())
      const file = (await create(src, false)).output
      const home = tempDir()
      const was = { ...testEnv }
      testEnv["HOME"] = home
      testEnv["LOCALBASE_ROOT"] = ""
      try {
        const path = defaultRoot ? join(home, ".local", "share", "local-base") : join(home, "a root of its own")
        const target = await ok(init(path))
        const unlock = await ok(lockAs(target, "127.0.0.1", 1, serviceId, serviceId === "" ? "" : "a-token"))
        try {
          const r = await result(stage(file, target.dir, true))
          if (r._tag === "Success") {
            r.success.discard()
            throw new Error("it was accepted, with a gateway running")
          }
          expect(text(r.failure)).toBe(want(process.pid, target.dir, note))
        } finally {
          await ok(unlock)
        }
      } finally {
        for (const k of Object.keys(testEnv)) delete testEnv[k]
        Object.assign(testEnv, was)
      }
    })
  }
})
