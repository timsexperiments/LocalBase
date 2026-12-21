// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/conf/active.go: RecordActive (Go covers it through the gateway's activation tests). */
import { expect, test } from "bun:test"
import { join } from "node:path"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { recordActive, type RunningConfig } from "../../src/conf/active.ts"
import { defaultConfig } from "../../src/conf/conf.ts"
import { cloneConfig, type Config } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { cleanUpAfterAll, run, tempDir } from "../store/helpers.ts"

cleanUpAfterAll()

const runningFrom = (c: Config): RunningConfig & { sets: number } => {
  let current = c
  const r = {
    sets: 0,
    config: () => current,
    setConfig: (next: Config) => {
      current = next
      r.sets++
    }
  }
  return r
}

test("only the active model is saved; the running overrides stay in memory", async () => {
  const root = tempDir()
  const st = await run(Store.open(join(root, "local-base.db")))
  try {
    const saved = defaultConfig(root, 64, builtInCatalog())
    saved.selected["llm"] = ["qwen3.5-4b-q4_k_m", "qwen3.6-35b-a3b-iq4_nl_xl"]
    await run(st.saveConfig(saved))
    // Saved since the gateway started: a token the running config doesn't know.
    const later = cloneConfig(saved)
    later.hfToken = "hf_saved_later"
    await run(st.saveConfig(later))
    const running = runningFrom({ ...cloneConfig(saved), port: 19999 })

    await run(recordActive(root, st.sql, running, "llm", "qwen3.5-4b-q4_k_m"))
    expect(running.sets).toBe(0) // already active: nothing to do

    await run(recordActive(root, st.sql, running, "llm", "qwen3.6-35b-a3b-iq4_nl_xl"))
    const after = await run(st.loadConfig())
    expect([after.active["llm"], after.port, after.hfToken]).toEqual([
      "qwen3.6-35b-a3b-iq4_nl_xl",
      saved.port,
      "hf_saved_later"
    ])
    expect([running.config().active["llm"], running.config().port, running.config().hfToken]).toEqual([
      "qwen3.6-35b-a3b-iq4_nl_xl",
      19999,
      "hf_saved_later"
    ])
  } finally {
    await run(st.close)
  }
})

test("with nothing saved, the running configuration is saved", async () => {
  const root = tempDir()
  const st = await run(Store.open(join(root, "local-base.db")))
  try {
    const running = runningFrom(defaultConfig(root, 64, builtInCatalog()))
    running.config().active["image"] = ""
    await run(recordActive(root, st.sql, running, "image", "dreamshaper-8-lcm"))
    expect((await run(st.loadConfig())).active["image"]).toBe("dreamshaper-8-lcm")
  } finally {
    await run(st.close)
  }
})
