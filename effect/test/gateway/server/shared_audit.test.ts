// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * shared_audit_lines_golden_test.go: the gateway's lines for the two events the command line writes
 * too (audit.local-sessions-revoked and audit.model-backend-changed), from each writer, against Go's
 * golden. The API key's id is masked.
 */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PERMISSIONS } from "../../../src/auth/auth.ts"
import { LOCAL_PATH_IMPORTS_KEY } from "../../../src/store/localSchema.ts"
import { createAPIKey } from "../../../src/store/keys.ts"
import { REPO } from "../../fixture.ts"
import { writeMoEGGUF } from "../../placement/placementtest.ts"
import { newGateway, waitFor } from "../gatewaytest.ts"

const GOLDEN = join(REPO, "internal/gateway/testdata/shared_audit_lines.golden")

const sorted = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(sorted)
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sorted((v as Record<string, unknown>)[k])])
    )
  }
  return v
}

/** encoding/json's escaping of <, > and &. */
const goJSON = (v: unknown) =>
  JSON.stringify(sorted(v)).replace(/[<>&]/g, (c) => `\\u00${c.charCodeAt(0).toString(16).padStart(2, "0")}`)

test("the gateway's shared audit lines", async () => {
  const g = await newGateway({ withLibrary: true })
  const k = await Effect.runPromise(createAPIKey(g.store.sql, "all", PERMISSIONS))
  // The import uses a local file, which is opt-in over the API.
  await Effect.runPromise(g.store.setSetting(LOCAL_PATH_IMPORTS_KEY, "on"))
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-golden-")))
  const source = join(dir, "golden-weights-q4_k_m.gguf")
  writeMoEGGUF(source, 1 << 20)
  const send = async (method: string, path: string, body?: string) => {
    const res = await g.fetch(path, {
      method,
      token: k.raw,
      ...(body === undefined ? {} : { body, headers: { "Content-Type": "application/json" } })
    })
    return { status: res.status, body: await res.text() }
  }
  const from = g.logs.records.length
  for (const [path, body] of [
    ["/_localbase/local-sessions", `{"action":"revoke-all"}`],
    ["/_localbase/local-sessions", `{"action":"revoke","id":"sess_1"}`],
    ["/_localbase/model-backend", `{"action":"reset","model":"qwen3.5-4b-q4_k_m"}`],
    [
      "/_localbase/model-imports",
      `{"action":"start","source":${JSON.stringify(source)},"task":"chat","id":"golden-import","name":"Golden","backend":"llama.cpp-cpu"}`
    ]
  ] as const) {
    const r = await send("POST", path, body)
    expect([path, body, r.status < 300, r.status < 300 ? "" : r.body]).toEqual([path, body, true, ""])
    if (path === "/_localbase/model-imports") {
      // The import runs on: wait for it to end, so nothing writes into the root after the test.
      const job = (JSON.parse(r.body) as { job: string }).job
      const done = await waitFor(30_000, async () => {
        const s = await send("GET", "/_localbase/model-imports?id=" + job)
        return !s.body.includes(`"state":"running"`)
      })
      expect(done).toBe(true)
    }
  }
  let got = ""
  for (const r of g.logs.records.slice(from)) {
    const attrs: Record<string, unknown> = { ...r.ann, ...r.attrs }
    const event = attrs["event"]
    if (event !== "audit.local-sessions-revoked" && event !== "audit.model-backend-changed") continue
    if (attrs["actor_id"] === k.key.id) attrs["actor_id"] = "<the API key's id>"
    got += goJSON({ attributes: attrs, message: r.message }) + "\n"
  }
  expect(got).toBe(fs.readFileSync(GOLDEN, "utf8"))
  fs.rmSync(dir, { recursive: true, force: true })
})
