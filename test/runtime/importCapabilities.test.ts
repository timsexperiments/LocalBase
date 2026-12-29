// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What an imported model can do: from its files, and then from the engine that ran it. */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { join } from "node:path"
import { load as loadBackends } from "../../src/backends/definition.ts"
import { artifact, model, type Variant, variant } from "../../src/models/model.ts"
import { can, importCapabilities } from "../../src/runtime/capabilities.ts"
import { openStore } from "../effects.ts"
import { type KV, writeGGUF } from "../gguf/builder.ts"
import { catalog, controller, MODEL_A, newTestLLM, run, StepHost, tempDir, use, waitFor, withEnv } from "./llmtest.ts"

const SHA = "a".repeat(64)

/** The lines about tools in the chat template of google/gemma-4-12b-it. */
const GEMMA_4 = `{%- if tools -%}
        {%- for tool in tools %}
            {{- '<|tool>' -}}
            {{- format_function_declaration(tool) | trim -}}
            {{- '<tool|>' -}}`
/** The end of the one of google/gemma-2-2b-it, which has none. */
const GEMMA_2 = `{% endfor %}{% if add_generation_prompt %}{{'<start_of_turn>model
'}}{% endif %}`

const weights = artifact({ filename: "w.gguf", role: "weights", required: true, sha256: SHA })
const projector = artifact({ filename: "mmproj.gguf", required: true, role: "projector", sha256: "b".repeat(64) })
const imported = (...artifacts: Array<typeof weights>) => importedAs([variant({ id: "q4", artifacts })])
const importedAs = (variants: ReadonlyArray<Variant>) =>
  model({ id: "mine", name: "Mine", tasks: ["chat"], variants: [...variants], origin: "import" })

const place = (dir: string, template?: string) => {
  const more: Record<string, KV> = template === undefined ? {} : { "tokenizer.chat_template": template }
  writeGGUF(join(dir, "w.gguf"), { "general.architecture": "gemma4", ...more })
}
const tools = async (dir: string, store?: Awaited<ReturnType<typeof openStore>>) => {
  const caps = await run(importCapabilities(store, undefined, { model: imported(weights), dir }))
  return [can(caps, "tool-calling"), caps.capabilities.find((c) => c.id === "tool-calling")?.source]
}

test.each([
  ["has tools", GEMMA_4, [true, "detected"]],
  ["has none", GEMMA_2, [false, undefined]],
  ["isn't there", undefined, [undefined, undefined]]
])("a chat template that %s", async (_name, template, want) => {
  const dir = tempDir()
  place(dir, template)
  expect(await tools(dir)).toEqual(want)
})

test("isn't known of a model whose files are gone", async () => {
  expect(await tools(tempDir())).toEqual([undefined, undefined])
})

test("what the engine reported of the same file decides", async () => {
  const dir = tempDir()
  const store = await openStore(tempDir())
  const report = (supported: boolean, artifactSha256 = SHA) =>
    run(
      store.recordRuntimeCapabilities({
        ...{ modelId: "mine", artifactSha256, capabilities: { "tool-calling": supported } },
        ...{ inputModalities: ["text"], buildInfo: "b1" }
      })
    )
  place(dir)
  await report(true, "c".repeat(64)) // of another file
  expect(await tools(dir, store)).toEqual([undefined, undefined])
  await report(true)
  expect(await tools(dir, store)).toEqual([true, "runtime"])
  place(dir, GEMMA_4)
  await report(false)
  expect(await tools(dir, store)).toEqual([false, undefined])
})

test("its projector says what it can be shown", async () => {
  const dir = tempDir()
  place(dir, GEMMA_4)
  writeGGUF(join(dir, "mmproj.gguf"), {
    "general.architecture": "clip",
    "clip.has_vision_encoder": true,
    "clip.has_audio_encoder": false
  })
  const seen = async (m: typeof weights | undefined) =>
    (
      await run(
        importCapabilities(undefined, undefined, {
          model: imported(...(m === undefined ? [weights] : [weights, m])),
          dir
        })
      )
    ).inputModalities
  expect(await seen(undefined)).toEqual(["text"])
  expect(await seen(projector)).toEqual(["text", "image"])
})

test("a projector it can do without may be missing, or only partly here", async () => {
  const dir = tempDir()
  place(dir, GEMMA_4)
  const optional = { ...projector, required: false, sizeBytes: 1 << 20 }
  const seen = async () => {
    const caps = await run(importCapabilities(undefined, undefined, { model: imported(weights, optional), dir }))
    return [can(caps, "tool-calling"), caps.inputModalities]
  }
  expect(await seen()).toEqual([true, ["text"]])
  writeGGUF(join(dir, "mmproj.gguf"), { "general.architecture": "clip", "clip.has_vision_encoder": true })
  expect(await seen()).toEqual([true, ["text"]])
})

test("of several variants, the selected one speaks if its files are here", async () => {
  const dir = tempDir()
  place(dir, GEMMA_4)
  writeGGUF(join(dir, "other.gguf"), { "general.architecture": "gemma4", "tokenizer.chat_template": GEMMA_2 })
  const one = (id: string, filename: string) => variant({ id, artifacts: [{ ...weights, filename }] })
  const mine = importedAs([one("absent", "absent.gguf"), one("able", "w.gguf"), one("plain", "other.gguf")])
  const by = async (id: string) =>
    can(await run(importCapabilities(undefined, undefined, { model: mine, dir }, id)), "tool-calling")
  expect([await by("plain"), await by("able"), await by("absent"), await by("")]).toEqual([false, true, true, true])
})

test("the engine is asked when an imported model first runs", async () => {
  const { m, models } = await newTestLLM(controller(new StepHost(50)))
  const entry = (await catalog()).byId(MODEL_A)!
  const files = entry.artifacts.map((a) =>
    artifact({ filename: a.filename, role: "weights", required: true, sizeBytes: a.expectedSizeBytes, sha256: SHA })
  )
  const mine = imported(...files)
  const backend = (await Effect.runPromise(loadBackends(""))).get("llama.cpp-cpu")!
  const target = { modelId: MODEL_A, model: mine, variant: mine.variants[0], backend, dir: models }
  m.d.gate = () => Effect.succeed({ target: { ...target, manual: true, imported: true } })
  await withEnv({ GGML_FAKE_TOOL_CALLS: "1" }, () => use(m, MODEL_A))
  const known = async () =>
    can(await run(importCapabilities(m.d.store, undefined, { model: mine, dir: models })), "tool-calling")
  await waitFor("the engine's answer", async () => (await known()) !== undefined)
  expect(await known()).toBe(true)
}, 30_000)
