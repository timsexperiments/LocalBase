// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/conf: configure_rules_test.go, restart_test.go, env_test.go, first_install_test.go and
 * former_test.go.
 */
import { describe, expect, test } from "bun:test"
import { ConfigProvider, Effect, Result } from "effect"
import { builtInCatalog, type Catalog, loadWithFormer } from "../../src/catalog/catalog.ts"
import { loadRoot } from "../../src/catalog/feed.ts"
import { isDecision, isEmbedding, type Spec } from "../../src/catalog/spec.ts"
import {
  activateFirstInstall,
  defaultConfig,
  DocumentError,
  keepFormerSelections,
  validateModels
} from "../../src/conf/conf.ts"
import { applyEnv, applyEnvFrom } from "../../src/conf/env.ts"
import { notBuiltIn, toggleChanged } from "../../src/conf/input.ts"
import { restartDecision } from "../../src/conf/restart.ts"
import { type Config, emptyConfig } from "../../src/store/config.ts"
import { cleanUpAfterAll, tempDir } from "../store/helpers.ts"

cleanUpAfterAll()

const withEnv = <A, E>(e: Effect.Effect<A, E>, env: Record<string, string> = {}) =>
  Effect.runPromise(Effect.result(e).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))))

test("TestNotBuiltIn", () => {
  const builtIn = builtInCatalog()
  const llm = builtIn.all().find((s) => s.kind === "llm")?.modelId ?? ""
  const stt = builtIn.all().find((s) => s.kind === "stt")?.modelId ?? ""
  expect(notBuiltIn(builtIn, "llm", [llm])).toEqual([])
  expect(notBuiltIn(builtIn, "llm", ["no-such", llm, stt, ""])).toEqual(["no-such", stt, ""])
  expect(notBuiltIn(builtIn, "stt", [])).toEqual([])
})

test.each([
  ["", "on", true],
  ["", "off", false],
  ["off", "on", true],
  ["on", "off", true],
  ["on", "on", false],
  ["off", "off", false]
] as const)("TestToggleChanged %p -> %p", (was, value, want) => {
  expect(toggleChanged(was, value)).toBe(want)
})

// The TS apply cases (apply.test.ts) as decisions.
test.each([
  ["auto", false, true, "stopped", true, true, ""], // auto starts a stopped managed service
  ["auto", false, true, "not_installed", true, true, ""], // and an uninstalled one
  ["auto", false, true, "failed", true, true, ""], // a failed restart is retried
  ["always", true, false, "running", true, true, ""], // always restarts without changes
  ["auto", false, false, "running", true, false, ""], // hot changes never restart
  ["never", false, true, "running", true, false, ""], // deferred
  ["auto", false, true, "foreground", true, false, "Cannot automatically restart"],
  ["auto", false, true, "unknown", true, false, "Cannot automatically restart"],
  ["auto", false, true, "stopping", true, false, "Cannot automatically restart"],
  ["always", false, false, "foreground", true, false, "Cannot safely restart"],
  ["always", false, false, "stopped", false, false, "Cannot safely restart"],
  ["auto", false, true, "stopped", false, false, "Cannot safely restart"],
  ["never", true, true, "running", true, false, "--wait requires"], // wait rejects deferred restart changes
  ["auto", true, false, "stopped", true, false, "--wait requires"],
  ["auto", true, false, "not_installed", true, false, "--wait requires"],
  ["auto", true, false, "foreground", true, false, ""], // waits for a foreground gateway
  ["never", true, false, "running", true, false, ""], // and a running one
  ["auto", true, true, "running", true, true, ""] // auto restarts, then waits
] as const)(
  "TestApplyDecision %s wait=%p required=%p %s manager=%p",
  (policy, wait, required, state, manager, restart, err) => {
    const r = restartDecision(policy, wait, required, state, manager)
    if (err === "") {
      expect(Result.isSuccess(r) ? r.success : r.failure.message).toBe(restart)
    } else {
      expect(Result.isFailure(r) ? r.failure.message : "no error").toContain(err)
      expect(Result.isFailure(r) && r.failure instanceof DocumentError).toBe(true)
    }
  }
)

describe("TestApplyEnv", () => {
  const start = (): Config => ({ ...emptyConfig(), host: "a", sttHost: "b", port: 1, sttPort: 2, ctxSize: 3 })

  test("applies every variable", async () => {
    const cfg = start()
    const r = await withEnv(applyEnv(cfg), {
      LOCALBASE_HOST: "llm.example",
      LOCALBASE_STT_HOST: "stt.example",
      LOCALBASE_PORT: "8081",
      LOCALBASE_STT_PORT: "8082",
      LOCALBASE_CTX_SIZE: "4096"
    })
    expect(Result.isSuccess(r)).toBe(true)
    expect([cfg.host, cfg.sttHost, cfg.port, cfg.sttPort, cfg.ctxSize]).toEqual([
      "llm.example",
      "stt.example",
      8081,
      8082,
      4096
    ])
  })

  test("a context size out of range is bad input", async () => {
    const r = await withEnv(applyEnv(emptyConfig()), { LOCALBASE_CTX_SIZE: "100" })
    expect(Result.isFailure(r) && r.failure instanceof DocumentError).toBe(true)
    expect(Result.isFailure(r) ? r.failure.message : "").toBe(
      "LOCALBASE_CTX_SIZE: must be an integer from 2048 to 2147483647"
    )
  })

  test("a port that isn't a number is bad input", () => {
    expect(applyEnvFrom(emptyConfig(), (n) => (n === "LOCALBASE_PORT" ? "80x" : undefined))?.message).toBe(
      "LOCALBASE_PORT: must be an integer from 1 to 65535"
    )
  })

  // TestApplyEnvLeavesWhatIsUnset
  test("unset or empty variables leave the configuration as it was", async () => {
    const cfg = start()
    const empty = Object.fromEntries(
      ["LOCALBASE_HOST", "LOCALBASE_STT_HOST", "LOCALBASE_PORT", "LOCALBASE_STT_PORT", "LOCALBASE_CTX_SIZE"].map(
        (n) => [n, ""]
      )
    )
    expect(Result.isSuccess(await withEnv(applyEnv(cfg), empty))).toBe(true)
    expect(cfg).toEqual(start())
    expect(applyEnvFrom(cfg, () => undefined)).toBeUndefined()
    expect(cfg).toEqual(start())
  })
})

describe("TestActivateFirstInstall", async () => {
  const loaded = await Effect.runPromise(loadWithFormer())
  const cat: Catalog = loaded
  let chat: Spec | undefined
  let other: Spec | undefined
  let decision: Spec | undefined
  let embedding: Spec | undefined
  for (const s of cat.all()) {
    if (s.kind !== "llm") continue
    if (isDecision(s)) decision = s
    else if (isEmbedding(s)) embedding = s
    else if (chat === undefined) chat = s
    else if (other === undefined) other = s
  }
  if (chat === undefined || other === undefined || decision === undefined || embedding === undefined) {
    throw new Error("the catalog lacks a model of each task")
  }
  const cases: ReadonlyArray<readonly [string, Spec, string, ReadonlyArray<string>, boolean]> = [
    ["no default", chat, "", [chat.modelId], true],
    ["default not installed", chat, other.modelId, [chat.modelId], true],
    ["default works", chat, other.modelId, [chat.modelId, other.modelId], false],
    ["imported default", chat, "imported-model", [chat.modelId], false],
    ["already the default", chat, chat.modelId, [chat.modelId], false],
    ["not actually installed", chat, "", [], false],
    ["a decision model", decision, "", [decision.modelId], false],
    ["an embedding model", embedding, other.modelId, [embedding.modelId], false]
  ]
  test.each(cases)("%s", (_, spec, active, installed, want) => {
    const cfg: Config = { ...emptyConfig(), active: { llm: active }, selected: { llm: [] } }
    const got = activateFirstInstall(cfg, spec, cat, (s) => installed.includes(s.modelId))
    expect(got).toBe(want)
    if (got) {
      expect(cfg.active["llm"]).toBe(spec.modelId)
      expect(cfg.selected["llm"]?.length).toBe(1)
    } else {
      expect(cfg.active["llm"]).toBe(active)
      expect(cfg.selected["llm"]?.length).toBe(0)
    }
  })
})

// Settings saved by an earlier release that name a former built-in entry, installed or not, stay
// valid after the upgrade (#368).
test("TestKeepFormerSelections", async () => {
  const root = tempDir()
  const loaded = await withEnv(loadRoot(root))
  if (Result.isFailure(loaded)) throw new Error(String(loaded.failure))
  const cat = loaded.success
  const cfg = defaultConfig(root, 64, cat)
  expect([cfg.active["llm"], cfg.active["image"]]).toEqual(["qwen3.5-4b-q4_k_m", "dreamshaper-8-lcm"])
  cfg.selected["llm"] = ["qwen3.5-9b-q4_k_m", "gpt-oss-20b-q4_k_m"]
  cfg.active["llm"] = "qwen3.5-9b-q4_k_m"
  cfg.selected["stt"] = ["whisper-tiny-en-q8_0"]
  cfg.active["stt"] = "whisper-tiny-en-q8_0"
  expect(validateModels(cfg, cat, false).length).toBeGreaterThan(0)
  expect(Result.isSuccess(await withEnv(keepFormerSelections(root, cfg, cat)))).toBe(true)
  expect(validateModels(cfg, cat, false)).toEqual([])
  for (const id of ["qwen3.5-9b-q4_k_m", "gpt-oss-20b-q4_k_m", "whisper-tiny-en-q8_0"]) {
    expect(cat.byId(id)?.tier).toBe("user")
  }
})
