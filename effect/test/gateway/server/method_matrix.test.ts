// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * method_matrix_test.go: for every registered path and every method a client sends, what the gateway
 * answers a caller with every permission, one with none, and one with no credential: the status, the
 * Allow header and the error envelope's type and code, against Go's goldens.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { PERMISSIONS } from "../../../src/auth/auth.ts"
import { listAPIKeys } from "../../../src/store/keys.ts"
import { REPO } from "../../fixture.ts"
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
        const want = readFileSync(join(REPO, "internal/gateway/testdata", GOLDENS[name] ?? ""), "utf8")
        const gl = got.split("\n")
        // The two protocol adapters inherit their native routes' method and permission rules.
        const wl = want.split("\n")
        for (const [alias, source] of [
          ["/v1/responses", "/v1/chat/completions"],
          ["/v1/decisions", "/v1/systemone"]
        ] as const) {
          const rows = wl.filter((l) => l.split("\t")[1] === source)
          expect(rows.length).toBe(METHODS.length)
          const index = wl.findIndex((l) => (l.split("\t")[1] ?? "") > alias && l.startsWith("GET\t"))
          expect(index).toBeGreaterThan(0)
          wl.splice(index, 0, ...rows.map((l) => l.replace(source, alias)))
        }
        const diffs: Array<string> = []
        for (let i = 0; i < Math.max(gl.length, wl.length); i++) {
          if (gl[i] !== wl[i]) diffs.push(`now: ${gl[i] ?? ""}\nwas: ${wl[i] ?? ""}`)
        }
        expect(diffs).toEqual([])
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
