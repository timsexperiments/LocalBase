// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { importedDir } from "../../src/acquire/plan.ts"
import { writeMoEGGUF } from "../placement/placementtest.ts"
import { roomyHost, sandbox } from "./harness.ts"
import { selectChat, tinyChat } from "./models.ts"

const box = sandbox()

test("without a gateway, connect gives the planned context and says it is a plan", async () => {
  const cli = await box.root(roomyHost())
  const weights = box.path("ctx-weights-q4_k_m.gguf")
  writeMoEGGUF(weights, 1 << 20)
  await cli.ok(`models import ${weights} --task chat --id ctx --name Ctx`)

  const overview = await cli.json("connect --model ctx")
  const planned: number = overview.context.tokens
  expect(planned).toBeGreaterThan(4096)
  expect(overview).toMatchObject({ context: { source: "planned" } })
  const said = `${planned} tokens, as planned without a running gateway`
  expect(await cli.ok("connect --model ctx")).toContain(`Context: ${said}\n`)
  expect(await cli.ok("connect opencode --model ctx")).toContain(`Context in these snippets: ${said}.`)
  // Only beside snippets that hold the figure.
  expect(await cli.ok("connect curl --model ctx")).not.toContain("Context in these snippets")

  const smaller = await cli.ok("connect opencode --model ctx --context 4096")
  expect(smaller).toContain(`"limit": { "context": 4096, "output": 2048 }`)
  expect(smaller).toContain(`Context in these snippets: 4096 tokens, as asked. The model's here: ${planned}.`)
  expect((await cli.json("connect codex --model ctx --context 4096")).context).toEqual({
    ...{ tokens: 4096, source: "option", model: planned }
  })
  for (const bad of [String(planned + 1), "2047", "0", "-1", "lots"])
    await cli.refused("context", "connect opencode --model ctx --context", bad)
}, 60_000)

test("low latency is asked for by name, and refused where a client's configuration cannot carry it", async () => {
  const cli = await box.root()
  for (const [args, want] of [
    ["--preset fast", "is not a preset"],
    ["--preset low-latency", "needs a client: codex, opencode"],
    ["continue --preset low-latency", "does not apply to continue"],
    ["curl --preset low-latency --create-key", "does not apply to curl"],
    ["opencode --context 4096", "the model's context here is not known"]
  ] as const)
    expect((await cli.refused(want, `connect ${args}`)).out).not.toContain("Created key")

  const low = await cli.run("connect opencode --preset low-latency")
  expect(low.out).toContain("only shortens replies on chat templates that read enable_thinking")
  const [model] = Object.values<Record<string, unknown>>(JSON.parse(low.stdout).provider.localbase.models)
  expect(model?.["options"]).toEqual({ chat_template_kwargs: { enable_thinking: false } })
  const plain = await cli.ok("connect opencode")
  expect(plain).not.toContain("chat_template_kwargs")
  expect(await cli.ok("connect opencode --preset default")).toBe(plain)
  expect(await cli.json("connect codex --preset low-latency")).toMatchObject({ preset: "low-latency" })
}, 60_000)

test("connect lists the installed chat models, and defaults to the active one", async () => {
  const cli = await box.root(roomyHost())
  await tinyChat(cli.dir, "tiny-chat")
  await tinyChat(cli.dir, "empty-chat", "")
  await selectChat(cli, "empty-chat", "qwen3.5-4b-q4_k_m", "tiny-chat")
  const variants = [{ id: "q4", artifacts: [{ filename: "w.gguf", role: "weights", required: true }] }]
  // One shares a catalog model's id.
  for (const [id, installed] of [
    ["imp-ready", true],
    ["imp-missing", false],
    ["tiny-chat", true]
  ] as const) {
    const definition = JSON.stringify({ id, tasks: ["chat"], variants, origin: "import" })
    await cli.store((st) => Effect.asVoid(st.saveImportedModel(id, definition)))
    if (!installed) continue
    mkdirSync(importedDir(cli.dir, id), { recursive: true, mode: 0o700 })
    writeFileSync(join(importedDir(cli.dir, id), "w.gguf"), "GGUF", { mode: 0o600 })
  }
  expect(await cli.json("connect")).toMatchObject({ models: ["tiny-chat", "imp-ready"], model: "tiny-chat" })
}, 60_000)
