// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { writeMoEGGUF } from "../placement/placementtest.ts"
import { cliOn, configuredRoot, roomyHost, runApp, sandbox } from "./harness.ts"

const box = sandbox()

test("models list names the loose files by kind and skips hidden ones", async () => {
  const root = await configuredRoot(box.path())
  for (const [kind, name] of [
    ["llm", "zeta-loose.gguf"],
    ["llm", "alpha-loose.safetensors"],
    ["llm", ".hidden.gguf"],
    ["stt", "voice.bin"]
  ] as const) {
    mkdirSync(join(root, "models", kind), { recursive: true, mode: 0o700 })
    writeFileSync(join(root, "models", kind, name), "x", { mode: 0o600 })
  }
  const cli = cliOn(root)
  const file = { source: "file", complete: true }
  expect((await cli.json("models", "list"))["models"]).toEqual([
    { id: "alpha-loose.safetensors", kind: "llm", ...file },
    { id: "zeta-loose.gguf", kind: "llm", ...file },
    { id: "voice.bin", kind: "stt", ...file }
  ])
  expect(await cli.ok("models", "list", "--kind", "llm")).toBe(
    "alpha-loose.safetensors (model file)\nzeta-loose.gguf (model file)\n"
  )
})

test("an exported definition can be deleted and added back", async () => {
  const root = await configuredRoot(box.path(), roomyHost())
  const cli = cliOn(root)
  const weights = box.path("weights-q4_k_m.gguf")
  mkdirSync(join(weights, ".."), { recursive: true })
  writeMoEGGUF(weights, 1 << 20)
  await cli.ok("models", "import", weights, "--task", "chat", "--id", "mine", "--name", "Mine")
  expect(await cli.ok("models", "list")).toBe(`llm:mine (imported from ${weights})\n`)
  expect((await cli.json("models", "list"))["models"]).toEqual([
    { id: "mine", kind: "llm", source: "import", from: weights, complete: true }
  ])
  const exported = await cli.ok("models", "export", "mine")
  const file = join(weights, "..", "mine.json")
  writeFileSync(file, exported.slice(exported.indexOf("{")))

  const refused = async (want: string, ...args: Array<string>) => {
    const r = await cli.run("models", ...args)
    expect({ args, code: r.code }).toEqual({ args, code: 2 })
    expect(r.out).toContain(want)
  }
  await refused("already exists", "add-definition", file)
  await refused("re-run with --yes", "delete", "mine")
  await cli.ok("models", "delete", "mine", "--yes")
  await refused("is not an imported model", "delete", "mine", "--yes")
  await refused("is not an imported model", "delete", "qwen3.5-4b-q4_k_m", "--yes")
  await refused("unable to read", "add-definition", join(root, "missing.json"))
  writeFileSync(join(root, "not.json"), "{not json")
  await refused("not valid JSON", "add-definition", join(root, "not.json"))
  expect(await cli.ok("models", "add-definition", file)).toContain("Added mine")
  expect(await cli.ok("models", "list")).toBe(`llm:mine (imported from ${weights}, files missing)\n`)
})

test("custom URL previews distinguish confirmation, missing task and planned download", async () => {
  const dir = box.path("mirror")
  const calls: string[] = []
  const mirror = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      calls.push(req.headers.get("range") ?? "")
      return new Response("x", { status: 206, headers: { "content-range": "bytes 0-0/4000" } })
    }
  })
  try {
    const args = [
      "--root",
      dir,
      "--json",
      "--non-interactive",
      "models",
      "import",
      mirror.url.origin + "/demo.gguf",
      "--allow-http",
      "--allow-private",
      "--dry-run"
    ]
    const preview = async (...flags: string[]) => {
      const r = await runApp([...args, ...flags], roomyHost())
      expect(r.code, r.out).toBe(0)
      return JSON.parse(r.stdout).data
    }
    expect((await preview()).status).toBe("confirm_source")
    expect(calls).toEqual([])
    expect((await preview("--yes")).status).toBe("choose_task")
    expect(await preview("--yes", "--task", "chat")).toMatchObject({
      status: "planned",
      plan: { totalBytes: 4000 },
      unchecked: expect.arrayContaining(["inference"])
    })
    expect(calls).toEqual(["bytes=0-0", "bytes=0-0"])
  } finally {
    mirror.stop(true)
  }
})
