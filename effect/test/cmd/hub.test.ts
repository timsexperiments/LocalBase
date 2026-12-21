// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase: hub_search_read_only_test.go.
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { limitOf } from "../../src/cmd/hubcmd.ts"
import { runApp, sandbox } from "./harness.ts"

const box = sandbox()

describe("hub_search_read_only_test.go", () => {
  // models search reads the saved Hugging Face token without writing: no migration, no change to the
  // database, and no line saying it read a copy.
  test("TestModelsSearchReadsTheTokenWithoutWriting", async () => {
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

// Not a Go test: what `models search --limit` says for inputs strconv.ParseFloat reads, checked
// against hubcmd.go's switch run on darwin/arm64.
describe("models search --limit", () => {
  const nan = "limit: Invalid input: expected number, received NaN"
  const int = "limit: Invalid input: expected int, received number"
  const small = "limit: Too small: expected number to be >=1"
  const big = "limit: Too big: expected number to be <=100"
  test.each([
    ["NaN", int],
    ["nAn", int],
    ["+nan", nan],
    ["INF", int],
    ["+INFINITY", int],
    ["-inf", int],
    ["infin", nan],
    ["0x10", nan],
    ["0x1p4", 16],
    ["0X1.8P1", 3],
    ["0x_1p0", 1],
    ["0x.1p4", 1],
    ["0x1.p1", 2],
    ["0xp1", nan],
    ["0x1p_4", nan],
    ["0x1p1_0", big],
    ["1_0", 10],
    ["1__0", nan],
    ["_1", nan],
    ["1_", nan],
    ["1_.5", nan],
    ["1._5", nan],
    ["1.5_0", int],
    ["1e1_0", big],
    ["1_e1", nan],
    ["0b101", nan],
    ["1e400", nan],
    ["1.7976931348623159e308", nan],
    ["1e308", int],
    ["1e20", int],
    ["-1e20", int],
    ["4e-400", small],
    ["5.", 5],
    [".5", int],
    ["1e", nan],
    ["1E2", 100],
    ["1_000", big],
    ["00012", 12],
    [" 50.0 ", 50],
    ["", nan]
  ] as const)("%p", (raw, want) => {
    const got = limitOf(raw)
    expect(typeof got === "number" ? got : got.message).toBe(want)
  })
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
