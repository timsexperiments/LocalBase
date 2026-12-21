// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** chat_candidates_golden_test.go: the chat picker's and the connect page's models, against Go's golden. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { importedDir } from "../../src/acquire/acquire.ts"
import { loadRoot } from "../../src/catalog/feed.ts"
import { writeUserEntry } from "../../src/catalog/user.ts"
import { open as openLibrary } from "../../src/library/library.ts"
import { Controller } from "../../src/memory/controller.ts"
import { artifact, marshalModel, model, variant } from "../../src/models/model.ts"
import { init } from "../../src/root/root.ts"
import { LLM, llmDeps } from "../../src/runtime/llm.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { open as openStore } from "../../src/store/handle.ts"
import { chatModels } from "../../src/web/chat.ts"
import { connectModels } from "../../src/web/connect.ts"
import { makeUI } from "../../src/web/ui.ts"
import { REPO } from "../fixture.ts"
import { cleanup, run, tempDir } from "../library/helpers.ts"
import { StepHost } from "../runtime/llmtest.ts"

/**
 * chatCandidatesRoot: two user catalog LLMs (tiny-chat, whose file is there, and zero-chat, whose one
 * file is there at 0 bytes and expects no size), a built-in one not installed, and three imported
 * chat models: one with its file, one without, and one that has tiny-chat's id.
 */
const chatCandidatesRoot = async () => {
  const r = await run(init(join(tempDir(), "root")))
  const st = await run(openStore(r.db))
  cleanup(() => run(Effect.ignore(st.close)))
  const base = fs.readFileSync(join(REPO, "internal/catalog/data/llm/qwen3.5-4b-q4_k_m.json"), "utf8")
  for (const [id, size] of [
    ["tiny-chat", 4],
    ["zero-chat", 0]
  ] as const) {
    const o = JSON.parse(base) as Record<string, unknown>
    o.modelId = id
    o.displayName = id
    o.artifacts = [
      {
        sourcePath: id + ".gguf",
        filename: id + ".gguf",
        expectedSizeBytes: size,
        sha256: "a".repeat(64),
        role: "primary"
      }
    ]
    await run(writeUserEntry(r.dir, o))
  }
  const llmDir = r.modelsDir("llm")
  fs.mkdirSync(llmDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(join(llmDir, "tiny-chat.gguf"), "GGUF", { mode: 0o600 })
  fs.writeFileSync(join(llmDir, "zero-chat.gguf"), "", { mode: 0o600 })
  const cat = await run(loadRoot(r.dir))
  expect(cat.diagnostics).toEqual([])
  const variants = [
    variant({ id: "q4", artifacts: [artifact({ filename: "w.gguf", role: "weights", required: true })] })
  ]
  for (const id of ["imp-ready", "imp-missing", "tiny-chat"])
    await run(st.saveImportedModel(id, marshalModel(model({ id, tasks: ["chat"], variants, origin: "import" }))))
  for (const id of ["imp-ready", "tiny-chat"]) {
    const dir = importedDir(r.dir, id)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(join(dir, "w.gguf"), "GGUF", { mode: 0o600 })
  }
  return { r, st, cat }
}

describe("chat candidates", () => {
  test("TestChatCandidatesGolden", async () => {
    const { r, st, cat } = await chatCandidatesRoot()
    const loaded = await run(Effect.result(st.loadConfig()))
    const cfg = loaded._tag === "Success" ? loaded.success : { ...emptyConfig(), root: r.dir }
    cfg.selected = { llm: ["zero-chat", "qwen3.5-4b-q4_k_m", "tiny-chat"] }
    cfg.active = { llm: "tiny-chat" }
    const lib = await run(openLibrary(r, st, cat, []))
    cleanup(() => run(lib.stopImports(5000)))
    const mem = new Controller({
      host: new StepHost(48),
      system: { percent: 0, minimumGB: 0 },
      bypass: false,
      sampler: () => Effect.succeed(undefined),
      nvidia: () => false
    })
    const llm = await run(
      LLM.make(
        llmDeps({
          root: r.dir,
          modelsDir: r.modelsDir("llm"),
          runtimesDir: r.runtimesDir,
          store: st,
          catalog: cat,
          memory: mem,
          memoryGB: 64,
          gate: lib.gate()
        }),
        cfg
      )
    )
    cleanup(() => run(llm.close()))
    const u = makeUI({ noAuth: true, library: lib, catalog: cat, store: st, rootDir: r.dir, llm }).ui
    const picker = await run(chatModels(u))
    // The one behaviour change 5-7f makes here: an import with a catalog model's id is listed once.
    expect(picker.filter((m) => m.id === "tiny-chat").length).toBe(1)
    let got = "chat picker:\n"
    for (const m of picker) got += "  " + m.id + (m.ready ? " ready" : "") + (m.default ? " default" : "") + "\n"
    got += "connect page:\n"
    for (const m of await run(connectModels(u))) got += "  " + m.ID + "\n"
    expect(got).toBe(fs.readFileSync(join(REPO, "internal/web/testdata/chat_candidates.golden"), "utf8"))
  })
})
