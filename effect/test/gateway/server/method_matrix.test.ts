// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * For every registered path and every method a client sends, what the gateway answers a caller with
 * every permission, one with none, and one with no credential: the status, the Allow header and the
 * error type and code, as recorded in testdata/ (rewrite it with UPDATE_GOLDEN=1 and read the diff).
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PERMISSIONS } from "../../../src/auth/auth.ts"
import { listAPIKeys } from "../../../src/store/keys.ts"
import { newGateway, raw } from "../gatewaytest.ts"
import { dash, envelopeKind, gatewayPatterns, matrixPaths } from "./matrix.ts"

const GOLDENS: Record<string, string> = {
  "every permission": "method_matrix.golden",
  "no permission": "method_matrix_no_permission.golden",
  anonymous: "method_matrix_anonymous.golden"
}
const METHODS = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "DELETE", "PATCH"]

describe("every route answers every method as pinned", async () => {
  const g = await newGateway({ whole: true })
  const full = await g.key(...PERMISSIONS)
  const none = await g.key()
  const sorted = [...matrixPaths(gatewayPatterns()).keys()].sort()
  for (const [name, key] of [
    ["every permission", full],
    ["no permission", none],
    ["anonymous", ""]
  ] as const) {
    test(
      name,
      async () => {
        const headers: Record<string, string> = key === "" ? {} : { Authorization: "Bearer " + key }
        let got = "# method\tpath\tstatus\tAllow\terror type\terror code\n"
        for (const path of sorted) {
          for (const method of METHODS) {
            const r = await raw(g.listening.port, method, path, headers)
            const [typ, code] = envelopeKind(r.body)
            got += `${method}\t${path}\t${r.status}\t${dash(r.headers.get("allow"))}\t${dash(typ)}\t${dash(code)}\n`
          }
        }
        const file = join(import.meta.dir, "testdata", GOLDENS[name] ?? "")
        if (process.env["UPDATE_GOLDEN"] === "1") writeFileSync(file, got)
        expect(got.split("\n")).toEqual(readFileSync(file, "utf8").split("\n"))
      },
      60_000
    )
  }

  test("nothing was started, run or changed", async () => {
    expect(g.llm.snapshot().state).toBe("idle")
    expect(g.server.runs.activeCount()).toBe(0)
    expect((await Effect.runPromise(listAPIKeys(g.store.sql))).length).toBe(2)
  })
})
