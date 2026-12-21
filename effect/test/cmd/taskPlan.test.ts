// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { writeUserEntry } from "../../src/catalog/user.ts"
import { run } from "./harness.ts"
import { createHash } from "node:crypto"
import { existsSync, writeFileSync, readFileSync, truncateSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { GIB } from "../../src/memory/estimate.ts"
import { configuredRoot, roomyHost, runApp, sandbox } from "./harness.ts"

const box = sandbox()
const plan = async (root: string, task: string, flags: string[] = [], host = roomyHost(true)) => {
  const result = await runApp(
    ["--root", root, "--non-interactive", "--json", "models", "recommend", "--task", task, ...flags],
    host
  )
  expect(result.code, result.out).toBe(0)
  return JSON.parse(result.stdout).data
}

test("an agent can validate the defaults without creating a root or being told to reset", async () => {
  const root = box.path()
  const args = ["--root", root, "config", "show"]
  const missing = await runApp(args)
  expect(missing.code).toBe(1)
  expect(missing.out).not.toContain("reset")
  const doc = await runApp([...args, "--defaults"], roomyHost())
  expect(doc.code).toBe(0)
  writeFileSync(join(box.dir, "defaults.toml"), doc.stdout)
  const r = await runApp(["--root", root, "config", "validate", "--file", join(box.dir, "defaults.toml")])
  expect(r.code, r.out).toBe(0)
  expect(existsSync(root)).toBe(false)
})

test("task planning on a fresh machine prefers small qualified models and keeps specialist tasks separate", async () => {
  const root = box.path()
  for (const [task, expected] of Object.entries({
    chat: "qwen3.5-4b",
    coding: "qwen3.5-4b",
    embeddings: "qwen3-embedding",
    decisions: "clef",
    transcription: "whisper-base",
    speech: "qwen3-tts",
    image: "dreamshaper",
    "image-edit": "juggernaut"
  })) {
    const p = await plan(root, task)
    expect(p.recommendedModelId).toStartWith(expected)
    expect(p.initialized).toBe(false)
    expect(p.unchecked).toContain("inference")
  }
  expect((await plan(root, "video")).models.length).toBeGreaterThan(0)
  expect(existsSync(root)).toBe(false)
})

test("an incompatible API, a tight budget and temporary pressure explain why no download should start", async () => {
  const root = box.path()
  expect((await plan(root, "coding", ["--api", "responses-stateful"])).status).toBe("unsupported_api")
  expect((await plan(root, "coding", ["--api", "responses"])).unchecked).toContain("client_compatibility")
  const p = await plan(root, "chat", ["--max-weights-mb", "0"])
  expect(p.status).toBe("no_match")
  expect(p.models[0].reasons).toContain("over_weight_budget")
  const low = await plan(root, "chat", [], {
    ...roomyHost(true),
    snapshot: Effect.succeed({ available: 10 * GIB, pressure: "normal" })
  })
  expect(low.recommendedModelId).toBeNull()
  expect(low.models[0].reasons).toContain("free_memory")
  expect(existsSync(root)).toBe(false)
})

test("explicit selections respect the task and memory ceiling", async () => {
  const root = await configuredRoot(box.path())
  const id = "qwen3.5-4b-q4_k_m"
  const p = await plan(root, "chat", ["--model", id, "--vram", "4"])
  expect(p.initialized).toBe(true)
  expect(p.models).toHaveLength(1)
  expect(p.models[0].reasons).toContain("over_vram_limit")
  for (const flags of [
    ["--task", "embeddings", "--model", id],
    ["--task", "chat", "--kind", "llm"],
    ["--task", "toString"],
    ["--api", "responses"],
    ["--task", "coding", "--max-weights-mb", "-1"]
  ]) {
    const r = await runApp(["--root", root, "models", "recommend", ...flags])
    expect(r.code, r.out).not.toBe(0)
  }
})

test("separate memory pools stay unverified and critical pressure blocks selection", async () => {
  const root = box.path()
  const p = await plan(root, "embeddings", ["--max-weights-mb", "1000"], roomyHost(false))
  expect(p.unchecked).toContain("memory_admission")
  expect(p.models[0].missingWeightBytes).toBeGreaterThan(0)
  expect(p.recommendedModelId).toBe("qwen3-embedding-0.6b-q8_0")
  const paused = await plan(root, "transcription", [], {
    ...roomyHost(false),
    snapshot: Effect.succeed({ available: 4 * GIB, pressure: "critical" })
  })
  expect(paused.status).toBe("no_match")
  expect(paused.models[0].reasons).toContain("critical_memory_pressure")
})

test("provision requires a pinned eligible model and previews specialist selection without replacing chat", async () => {
  const root = box.path()
  const args = ["--root", root, "--json", "models", "provision", "--task", "embeddings"]
  const preview = await runApp(args, roomyHost())
  expect(preview.code, preview.out).toBe(0)
  const { changes } = JSON.parse(preview.stdout).data
  expect(changes.previousDefault).toBeTruthy()
  expect(changes.nextDefault).toBe(changes.previousDefault)
  for (const flags of [[], ["--model", changes.select, "--max-weights-mb", "0"]]) {
    const result = await runApp([...args, ...flags, "--apply"], roomyHost())
    expect(result.code).not.toBe(0)
  }
  expect(existsSync(root)).toBe(false)
})

test("maintenance dry runs preserve settings and report the deletion boundary", async () => {
  const root = await configuredRoot(box.path())
  const cli = (...args: string[]) => runApp(["--root", root, "--json", ...args])
  for (const action of ["reset", "uninstall"]) {
    const r = await cli(action, "--dry-run")
    expect(r.code, r.out).toBe(0)
    const plan = JSON.parse(r.stdout).data
    expect(plan.recursive).toBe(action === "uninstall")
    expect(plan.remove).toContain(action === "uninstall" ? root : join(root, "local-base.db"))
    expect((await cli(action, "--dry-run", "--yes")).code).not.toBe(0)
  }
  expect((await cli("config", "show")).code).toBe(0)
})

test("provision verifies local artifacts, persists a new default and can be repeated offline", async () => {
  const host = roomyHost()
  const root = await configuredRoot(box.path(), host)
  const base = JSON.parse(
    readFileSync(join(import.meta.dir, "../../../internal/catalog/data/llm/qwen3.5-4b-q4_k_m.json"), "utf8")
  )
  const id = "tiny-chat"
  const filename = id + ".gguf"
  await run(
    writeUserEntry(root, {
      ...base,
      modelId: id,
      capabilities: ["text-generation"],
      artifacts: [
        {
          filename,
          sourcePath: filename,
          role: "primary",
          expectedSizeBytes: 4,
          sha256: createHash("sha256").update("GGUF").digest("hex")
        }
      ]
    })
  )
  writeFileSync(join(root, "models", "llm", filename), "GGUF")
  const cli = (...args: string[]) => runApp(["--root", root, "--json", ...args], host)
  const coding = await cli("models", "provision", "--task", "coding", "--model", id)
  expect(coding.code).not.toBe(0)
  expect(coding.out).toContain("--task chat")
  const imported = await cli("models", "recommend", "--task", "chat", "--model", "outside-catalog")
  expect(imported.code).not.toBe(0)
  expect(imported.out).toContain("library import")
  for (let i = 0; i < 2; i++) {
    const r = await cli("models", "provision", "--task", "chat", "--model", id, "--max-weights-mb", "0", "--apply")
    expect(r.code, r.out).toBe(0)
    expect(JSON.parse(r.stdout).data.verified).toBe(true)
  }
  expect(JSON.parse((await cli("config", "show")).stdout).data.document).toContain('activeLlmModel = "tiny-chat"')
  const path = join(root, "models", "llm", filename)
  writeFileSync(path, "oops")
  const bad = await cli("models", "provision", "--task", "chat", "--model", id, "--max-weights-mb", "0", "--apply")
  expect(bad.code).not.toBe(0)
  expect(bad.out).toContain("weight budget")
  expect(readFileSync(path, "utf8")).toBe("oops")
})

test("weight cleanup previews unselected files and protects selected models", async () => {
  const root = await configuredRoot(box.path())
  const cli = (...args: string[]) => runApp(["--root", root, "--json", "models", "remove-weights", ...args])
  const id = "qwen3-embedding-4b-q4_k_m"
  const a = JSON.parse(
    readFileSync(join(import.meta.dir, "../../../internal/catalog/data/llm/" + id + ".json"), "utf8")
  ).artifacts[0]
  const file = join(root, "models", "llm", a.filename)
  writeFileSync(file, "")
  truncateSync(file, a.expectedSizeBytes)
  const plan = await cli(id)
  expect(plan.code, plan.out).toBe(0)
  expect(JSON.parse(plan.stdout).data.bytes).toBe(a.expectedSizeBytes)
  expect(existsSync(file)).toBe(true)
  expect((await cli("qwen3.5-4b-q4_k_m", "--yes")).code).not.toBe(0)
  const r = await cli(id, "--yes")
  expect(r.code, r.out).toBe(0)
  expect(existsSync(file)).toBe(false)
})
