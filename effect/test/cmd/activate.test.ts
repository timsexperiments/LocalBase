// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase/activate_test.go: activations (conf.recordActive) and serve's on-demand install token
// (install.currentHfToken) against a root configure made.
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { recordActive, type RunningConfig } from "../../src/conf/active.ts"
import { currentHfToken } from "../../src/install/byid.ts"
import * as root from "../../src/root/root.ts"
import { cloneConfig, type Config, loadConfig, saveConfig } from "../../src/store/config.ts"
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

describe("activate_test.go", () => {
  // The finding: each activation saved what this process remembered, so activations at once lost each
  // other's kinds.
  test("TestActivationsAtOnceAllLand", async () => {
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

  // And a freshly saved token was overwritten by the one this process remembered.
  test("TestAnActivationKeepsAFreshlySavedToken", async () => {
    const { r, st, running, close } = await activationRoot()
    try {
      const saved = cloneConfig(await run(loadConfig(st.sql)))
      saved.hfToken = "saved-after-the-gateway-started"
      await run(saveConfig(st.sql, saved))
      await run(recordActive(r.dir, st.sql, running, "stt", "model-b"))
      const after = await run(loadConfig(st.sql))
      expect(after.hfToken).toBe(saved.hfToken)
      expect(after.active["stt"]).toBe("model-b")
      expect(running.config().hfToken).toBe(saved.hfToken)
    } finally {
      await close()
    }
  })

  // What only this process has (the environment, serve's flags) isn't saved, and isn't lost from it.
  test("TestAnActivationDoesNotSaveTheRunningOverrides", async () => {
    const { r, st, running, close } = await activationRoot()
    try {
      const savedHost = running.config().host
      const over = cloneConfig(running.config())
      over.host = "override.example"
      running.setConfig(over)
      await run(recordActive(r.dir, st.sql, running, "stt", "model-b"))
      expect((await run(loadConfig(st.sql))).host).toBe(savedHost)
      expect(running.config().host).toBe("override.example")
    } finally {
      await close()
    }
  })

  // Already active is nothing to do, not a write.
  test("TestActivatingTheActiveModelWritesNothing", async () => {
    const { r, st, running, close } = await activationRoot()
    try {
      await run(recordActive(r.dir, st.sql, running, "stt", "model-b"))
      const saved = cloneConfig(await run(loadConfig(st.sql)))
      saved.active["stt"] = "changed-elsewhere"
      await run(saveConfig(st.sql, saved))
      await run(recordActive(r.dir, st.sql, running, "stt", "model-b"))
      expect((await run(loadConfig(st.sql))).active["stt"]).toBe("changed-elsewhere")
    } finally {
      await close()
    }
  })

  // serve's on-demand install runs long after it read its configuration.
  test("TestAnOnDemandInstallUsesTheTokenSavedSinceStartup", async () => {
    const { st, running } = await activationRoot()
    const saved = cloneConfig(await run(loadConfig(st.sql)))
    saved.hfToken = "saved-after-the-gateway-started"
    await run(saveConfig(st.sql, saved))
    expect(await run(currentHfToken(st, running.config()))).toBe(saved.hfToken)
    await run(st.close)
    const startup = cloneConfig(running.config())
    startup.hfToken = "from-startup"
    // With the store unreadable, it falls back to what it started with.
    expect(await run(currentHfToken(st, startup))).toBe("from-startup")
  })
})
