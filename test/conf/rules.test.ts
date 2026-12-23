// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What follows a change: whether the gateway restarts, which model becomes active, and what is saved. */
import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { join } from "node:path"
import { builtInCatalog, type Catalog } from "../../src/catalog/catalog.ts"
import { isDecision, isEmbedding, type Spec } from "../../src/catalog/spec.ts"
import { recordActive } from "../../src/conf/active.ts"
import { activateFirstInstall, defaultConfig } from "../../src/conf/conf.ts"
import { restartDecision } from "../../src/conf/restart.ts"
import { cloneConfig, type Config, emptyConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { loadWithFormer } from "../catalog/former.ts"
import { cleanUpAfterAll, run, tempDir } from "../store/helpers.ts"

cleanUpAfterAll()

describe("applying a document", () => {
  const CANNOT = "Cannot automatically restart"
  const UNSAFE = "Cannot safely restart"
  const DEFERRED = "--wait requires"
  test.each([
    ["auto", false, true, "stopped", true, true],
    ["auto", false, true, "not_installed", true, true],
    ["auto", false, true, "failed", true, true],
    ["auto", false, true, "foreground", true, CANNOT],
    ["auto", false, true, "unknown", true, CANNOT],
    ["auto", false, true, "stopping", true, CANNOT],
    ["auto", false, true, "stopped", false, UNSAFE],
    ["auto", false, true, "not_installed", false, false],
    ["auto", false, false, "running", true, false],
    ["auto", true, true, "running", true, true],
    ["auto", true, false, "foreground", true, false],
    ["auto", true, false, "stopped", true, DEFERRED],
    ["auto", true, false, "not_installed", true, DEFERRED],
    ["always", true, false, "running", true, true],
    ["always", false, false, "foreground", true, UNSAFE],
    ["always", false, false, "stopped", false, UNSAFE],
    ["never", false, true, "running", true, false],
    ["never", true, false, "running", true, false],
    ["never", true, true, "running", true, DEFERRED]
  ] as const)(
    "--restart %s, wait %p, needs a restart %p, gateway %s, service manager %p: %p",
    (policy, wait, required, state, manager, want) => {
      const r = restartDecision(policy, wait, required, state, manager)
      expect(Result.isSuccess(r) ? r.success : r.failure.message).toEqual(
        typeof want === "string" ? expect.stringContaining(want) : want
      )
    }
  )
})

describe("a first install", async () => {
  const cat: Catalog = await Effect.runPromise(loadWithFormer())
  const llms = cat.all().filter((s) => s.kind === "llm")
  const chats = llms.filter((s) => !isDecision(s) && !isEmbedding(s))
  const found = [chats[0], chats[1], llms.find(isDecision), llms.find(isEmbedding)]
  const [chat, other, decision, embedding] = found as [Spec, Spec, Spec, Spec]
  const id = (s: Spec) => s.modelId
  test.each<[string, Spec, string, ReadonlyArray<string>, boolean]>([
    ["with no default", chat, "", [id(chat)], true],
    ["when the default isn't installed", chat, id(other), [id(chat)], true],
    ["not when the default works", chat, id(other), [id(chat), id(other)], false],
    ["not over an imported default", chat, "imported-model", [id(chat)], false],
    ["not when it's the default already", chat, id(chat), [id(chat)], false],
    ["not when it isn't installed after all", chat, "", [], false],
    ["not as a decision model", decision, "", [id(decision)], false],
    ["not as an embedding model", embedding, id(other), [id(embedding)], false]
  ])("becomes the active model %s", (_, spec, active, installed, becomes) => {
    const cfg: Config = { ...emptyConfig(), active: { llm: active }, selected: { llm: [] } }
    expect(activateFirstInstall(cfg, spec, cat, (s) => installed.includes(s.modelId))).toBe(becomes)
    expect([cfg.active["llm"], cfg.selected["llm"]]).toEqual(becomes ? [id(spec), [id(spec)]] : [active, []])
  })
})

describe("the model a running gateway activates", () => {
  const recorded = async (saved: Config | undefined, running: Config, kind: string, id: string) => {
    const root = tempDir()
    const st = await run(Store.open(join(root, "local-base.db")))
    let config = running
    const holder = { config: () => config, setConfig: (next: Config) => void (config = next) }
    try {
      if (saved !== undefined) await run(st.saveConfig(saved))
      await run(recordActive(root, st.sql, holder, kind, id))
      return { config, saved: await run(st.loadConfig()) }
    } finally {
      await run(st.close)
    }
  }
  const [CHAT, BIG_CHAT] = ["qwen3.5-4b-q4_k_m", "qwen3.6-35b-a3b-iq4_nl_xl"]
  const started = defaultConfig("/r", 64, builtInCatalog())
  started.selected["llm"] = [CHAT, BIG_CHAT]

  test("is saved alone: overrides stay in memory, and what was saved since is kept and taken up", async () => {
    const since = { ...cloneConfig(started), hfToken: "hf_saved_since" }
    const after = await recorded(since, { ...cloneConfig(started), llmPort: 19999 }, "llm", BIG_CHAT)
    const both = { active: expect.objectContaining({ llm: BIG_CHAT }), hfToken: "hf_saved_since" }
    expect(after.saved).toMatchObject({ ...both, llmPort: started.llmPort })
    expect(after.config).toMatchObject({ ...both, llmPort: 19999 })
  })

  test("changes nothing when it's active already", async () => {
    const running = cloneConfig(started)
    expect((await recorded(started, running, "llm", CHAT)).config).toBe(running)
  })

  test("is saved with the running configuration when nothing was", async () => {
    const { saved } = await recorded(
      undefined,
      { ...cloneConfig(started), active: { ...started.active, image: "" } },
      "image",
      "dreamshaper-8-lcm"
    )
    expect(saved.active["image"]).toBe("dreamshaper-8-lcm")
  })
})
