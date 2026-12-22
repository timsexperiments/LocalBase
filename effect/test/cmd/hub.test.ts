// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { runApp, sandbox } from "./harness.ts"

const box = sandbox()

describe("hub search read only", () => {
  // models search reads the saved Hugging Face token without writing: no migration, no change to the
  // database, and no line saying it read a copy.
  test("models search reads the token without writing", async () => {
    const auths: Array<string> = []
    const hub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        auths.push(req.headers.get("authorization") ?? "")
        return new Response("[]", { headers: { "content-type": "application/json" } })
      }
    })
    const names = ["HF_ENDPOINT", "HF_TOKEN", "XDG_CACHE_HOME"]
    const saved = Object.fromEntries(names.map((k) => [k, process.env[k]]))
    process.env["HF_ENDPOINT"] = `http://127.0.0.1:${hub.port}`
    process.env["HF_TOKEN"] = ""
    process.env["XDG_CACHE_HOME"] = box.path("cache")
    try {
      const dir = box.path()
      const made = await runApp([
        "--root",
        dir,
        "configure",
        "--defaults",
        "--no-create-key",
        "--hf-token",
        "hf_planted_search_token"
      ])
      expect({ code: made.code, out: made.code === 0 ? "" : made.out }).toEqual({ code: 0, out: "" })
      const db = join(dir, "local-base.db")
      const rw = new Database(db)
      rw.run("DROP TABLE model_placements")
      rw.close()
      const tableThere = () => {
        const ro = new Database(db, { readonly: true })
        try {
          const row = ro
            .query<{ n: number }, []>(
              "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'model_placements'"
            )
            .get()
          return row?.n === 1
        } finally {
          ro.close()
        }
      }
      const sum = () => createHash("sha256").update(readFileSync(db)).digest("hex")
      const before = sum()
      const r = await runApp(["--root", dir, "models", "search", "qwen"])
      expect(r.code).toBe(0)
      expect(r.out).not.toContain("Could not read this root's saved Hugging Face token")
      expect(r.out).not.toContain("Read a copy")
      expect(auths.join(",")).toContain("Bearer hf_planted_search_token")
      expect(tableThere()).toBe(false)
      expect(sum()).toBe(before)
    } finally {
      void hub.stop(true)
      for (const k of names) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
  }, 60_000)
})

test.each(["0", "101", "1.5", "0x10", "lots"])("models search refuses --limit %s", async (limit) => {
  const r = await runApp(["--root", box.path(), "models", "search", "qwen", "--limit", limit])
  expect(r.code).toBe(2)
  expect(r.out).toContain("--limit")
})

test("preview resolves Hub files without registering weights and apply guards against revision drift", async () => {
  const dir = box.path("preview")
  const sha = "a".repeat(40)
  const hub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (r) =>
      new URL(r.url).pathname === "/api/models"
        ? Response.json([{ id: "demo/example", sha, tags: ["gguf"], pipeline_tag: "text-generation", downloads: 50 }])
        : Response.json({
            id: "demo/example",
            sha,
            pipeline_tag: "text-generation",
            siblings: [{ rfilename: "example-Q4_K_M.gguf", lfs: { sha256: "b".repeat(64), size: 2_000_000_000 } }]
          })
  })
  const saved = process.env.HF_ENDPOINT
  const token = process.env.HF_TOKEN
  process.env.HF_ENDPOINT = hub.url.origin
  process.env.HF_TOKEN = ""
  try {
    const args = ["--root", dir, "--json", "models", "add", "hf:demo/example:q4_k_m", "--id", "preview-model"]
    const search = await runApp(["--root", dir, "--json", "models", "search", "demo", "--preview"])
    expect(search.code, search.out).toBe(0)
    expect(JSON.parse(search.stdout).data.results[0].preview).toMatchObject({
      defaultPath: "example-Q4_K_M.gguf",
      choices: [{ sizeBytes: 2_000_000_000, fit: { verdict: expect.any(String) } }]
    })
    const preview = await runApp([...args, "--dry-run"])
    expect(preview.code, preview.out).toBe(0)
    expect(JSON.parse(preview.stdout).data).toMatchObject({
      dryRun: true,
      modelId: "preview-model",
      revision: sha,
      totalBytes: 2_000_000_000,
      fit: { verdict: expect.any(String) },
      installedPath: null
    })
    const path = join(dir, "catalog.d", "preview-model.json")
    expect(existsSync(path)).toBe(false)
    expect(existsSync(join(dir, "local-base.db"))).toBe(false)
    expect((await runApp([...args, "--dry-run", "--install"])).code).not.toBe(0)
    const changed = await runApp([...args, "--expect-revision", "c".repeat(40)])
    expect(changed.code).not.toBe(0)
    expect(changed.out).toContain("revision changed")
    expect(existsSync(path)).toBe(false)
    const apply = await runApp([...args, "--expect-revision", sha])
    expect(apply.code, apply.out).toBe(0)
    expect(existsSync(path)).toBe(true)
  } finally {
    hub.stop(true)
    if (saved === undefined) delete process.env.HF_ENDPOINT
    else process.env.HF_ENDPOINT = saved
    if (token === undefined) delete process.env.HF_TOKEN
    else process.env.HF_TOKEN = token
  }
})
