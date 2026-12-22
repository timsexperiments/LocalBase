// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { recordActive, type RunningConfig } from "../../src/conf/active.ts"
import * as root from "../../src/root/root.ts"
import { cloneConfig, type Config, loadConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { configuredRoot, run, sandbox } from "./harness.ts"

const box = sandbox()

/** heldConfig: a gateway's running copy. */
const held = (c: Config): RunningConfig => {
  let cfg = c
  return { config: () => cfg, setConfig: (next) => void (cfg = next) }
}

/** activationRoot: a root with a saved configuration, and a gateway's running copy of it. */
const activationRoot = async () => {
  const dir = await configuredRoot(box.path())
  const r = await run(root.init(dir))
  const st = await run(Store.open(r.db))
  const running = held(cloneConfig(await run(loadConfig(st.sql))))
  return { r, st, running, close: () => run(Effect.ignore(st.close)) }
}

describe("activate", () => {
  // Each activation merges into the saved configuration, so concurrent ones don't lose each other's kinds.
  test("activations at once all land", async () => {
    const { r, st, running, close } = await activationRoot()
    try {
      const want: Record<string, string> = {
        llm: "model-a",
        stt: "model-b",
        tts: "model-c",
        image: "model-d",
        video: "model-e"
      }
      await run(
        Effect.all(
          Object.entries(want).map(([kind, id]) => recordActive(r.dir, st.sql, running, kind, id)),
          { concurrency: "unbounded" }
        )
      )
      const saved = await run(loadConfig(st.sql))
      for (const [kind, id] of Object.entries(want)) {
        expect({ kind, saved: saved.active[kind] }).toEqual({ kind, saved: id })
        expect({ kind, running: running.config().active[kind] }).toEqual({ kind, running: id })
      }
    } finally {
      await close()
    }
  })
})
