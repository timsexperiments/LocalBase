// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Command-line input, override files, row rules and the public shape. */
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { check, defaultConfig, publicConfig, validateRow } from "../../src/conf/conf.ts"
import { mergeInput } from "../../src/conf/input.ts"
import { type Overrides, parseOverrides } from "../../src/conf/overrides.ts"
import { cloneConfig } from "../../src/store/config.ts"

const cat = builtInCatalog()
const base = () => defaultConfig("/r", 64, cat)

const overrides = (text: string): Overrides => {
  const r = parseOverrides(text)
  if (Result.isFailure(r)) throw new Error(r.failure.message)
  return r.success
}
const refusal = (text: string): string => {
  const r = parseOverrides(text)
  return Result.isFailure(r) ? r.failure.message : "parsed"
}

describe("parseOverrides", () => {
  test("reads every known key", () => {
    const o = overrides(
      [
        `root = "/x"`,
        `gatewayHost = "h"`,
        `llmHost = "l"`,
        `sttHost = "s"`,
        `hfToken = "t"`,
        `otelEndpoint = "https://otel.example:4318"`,
        `otelHeaders = "a=b"`,
        `ctxMode = "explicit"`,
        `parallel = 2`,
        `gatewayPort = 9000`,
        `llmPort = 9002`,
        `sttPort = 9001`,
        `ctxSize = 4096`,
        `otelSampleRatio = 50`,
        `selectedLlmModels = ["qwen3.5-4b-q4_k_m"]`,
        `activeLlmModel = "qwen3.5-4b-q4_k_m"`,
        `[memory.systemReserve]`,
        `percent = 20`,
        `[memory.acceleratorReserve]`,
        `minimumGb = 4.5`
      ].join("\n")
    )
    expect(o).toEqual({
      root: "/x",
      gatewayHost: "h",
      llmHost: "l",
      sttHost: "s",
      hfToken: "t",
      otelEndpoint: "https://otel.example:4318",
      otelHeaders: "a=b",
      ctxMode: "explicit",
      parallel: "2",
      gatewayPort: 9000,
      llmPort: 9002,
      sttPort: 9001,
      ctxSize: 4096,
      otelSampleRatio: 50,
      selected: { llm: ["qwen3.5-4b-q4_k_m"] },
      active: { llm: "qwen3.5-4b-q4_k_m" },
      // A reserve the file names starts from its default.
      systemReserve: { percent: 20, minimumGb: 8 },
      acceleratorReserve: { percent: 10, minimumGb: 4.5 }
    })
  })

  test.each([
    ["gatewayPort = 2273.5", "gatewayPort: must be an integer from 1 to 65535"],
    ["llmPort = 0", "llmPort: must be an integer from 1 to 65535"],
    ["otelSampleRatio = 101", "otelSampleRatio: must be an integer from 0 to 100"],
    ["gatewayHost = 1", "gatewayHost: Invalid input: expected string"],
    [`ctxMode = "fast"`, `ctxMode: Invalid option: expected one of "auto"|"explicit"`],
    ["parallel = 5", `parallel: must be "auto" or 1-4`],
    [`parallel = "2"`, `parallel: must be "auto" or 1-4`],
    ["parallel = true", `parallel: must be "auto" or 1-4`],
    [`otelEndpoint = "ftp://x"`, "otelEndpoint: must use http or https"],
    ["memory = 1", "memory: Invalid input: expected object"],
    ["[memory.other]\na = 1", "memory.other: Unrecognized key"],
    [`[memory.systemReserve]\npercent = "x"`, "memory.systemReserve.percent: Invalid input: expected number"],
    ["[memory.systemReserve]\npercent = 101", "memory.systemReserve.percent: Invalid value"],
    ["[memory.systemReserve]\nother = 1", "memory.systemReserve.other: Invalid value"],
    [`selectedLlmModels = "x"`, "selectedLlmModels: Invalid input: expected array"],
    [`selectedLlmModels = [1]`, "selectedLlmModels: Invalid input: expected string"],
    ["activeSttModel = 1", "activeSttModel: Invalid input: expected string"],
    ["nope = 1", "nope: Unrecognized key"],
    [`host = "0.0.0.0"`, "host: Ambiguous key: use gatewayHost for the gateway, or llmHost for the chat runtime"],
    ["port = 18000", "port: Ambiguous key: use gatewayPort for the gateway, or llmPort for the chat runtime"],
    // Sorted by key, joined.
    ["zeta = 1\nalpha = 2", "alpha: Unrecognized key; zeta: Unrecognized key"]
  ])("%p is refused", (text, want) => {
    expect(refusal(text)).toBe(want)
  })

  test("a document that doesn't parse names the line", () => {
    expect(refusal("port = ")).toStartWith("Invalid TOML configuration: line 1:")
  })
})

describe("mergeInput", () => {
  test("an option wins over the file, the file over what is saved", () => {
    const cfg = base()
    const r = mergeInput(
      cfg,
      { gatewayHost: "flag-host", llmPort: "9100" },
      overrides(`gatewayHost = "file"\nllmHost = "file-llm"\ngatewayPort = 9000\nllmPort = 9001`),
      cat
    )
    expect(r).toEqual({ warnings: [] })
    expect([cfg.gatewayHost, cfg.llmHost, cfg.gatewayPort, cfg.llmPort]).toEqual(["flag-host", "file-llm", 9000, 9100])
  })

  test.each([
    [{ gatewayPort: "x" }, "--port must be an integer"],
    [{ llmPort: "x" }, "--llm-port must be an integer"],
    [{ gatewayPort: " 70000 " }, "port: must be from 1 to 65535"],
    [{ ctxMode: "fast" }, `ctxMode: Invalid option: expected one of "auto"|"explicit"`],
    [{ parallel: "9" }, "Invalid parallel value: 9. Use 'auto' or an integer from 1 to 4."],
    [{ otelEndpoint: "ftp://x" }, "otelEndpoint: must use http or https"],
    [{ models: { llm: [] } }, "llmModels: Too small: expected array to have >=1 items"],
    [{ models: { llm: ["nope"] } }, "selectedLlmModels.0: must name a catalog llm model with compatible modalities"],
    [{ active: { stt: "" } }, "activeStt: Too small: expected string to have >=1 characters"],
    [{ defaultLlms: ["nope"] }, "defaultLlmModels: nope must also be present in selectedLlmModels"],
    [
      { active: { llm: "nope" } },
      "activeLlmModel: must name a catalog llm model with compatible modalities; activeLlmModel: must also be present in its selected model list"
    ]
  ])("%p is refused", (input, want) => {
    expect(mergeInput(base(), input, undefined, cat).error?.message).toBe(want)
  })

  test("a new selection moves the active model to its first entry", () => {
    const cfg = base()
    const ids = ["qwen3.6-35b-a3b-iq4_nl_xl", "qwen3.5-4b-q4_k_m"]
    expect(mergeInput(cfg, { models: { llm: ids }, defaultLlms: ids }, undefined, cat).error).toBeUndefined()
    expect(cfg.active["llm"]).toBe("qwen3.5-4b-q4_k_m") // still selected, so kept
    expect(cfg.defaultLlms).toEqual(ids)
    const other = base()
    mergeInput(other, { models: { llm: ["qwen3.6-35b-a3b-iq4_nl_xl"] } }, undefined, cat)
    expect(other.active["llm"]).toBe("qwen3.6-35b-a3b-iq4_nl_xl")
  })

  test("a single default becomes the active model", () => {
    const cfg = base()
    cfg.selected["llm"] = ["qwen3.6-35b-a3b-iq4_nl_xl", "qwen3.5-4b-q4_k_m"]
    expect(mergeInput(cfg, { defaultLlms: ["qwen3.6-35b-a3b-iq4_nl_xl"] }, undefined, cat).error).toBeUndefined()
    expect(cfg.active["llm"]).toBe("qwen3.6-35b-a3b-iq4_nl_xl")
    expect(cfg.defaultLlms).toBeUndefined()
  })

  test("secrets on the command line warn, without repeating them", () => {
    const r = mergeInput(base(), { hfToken: "hf_secret", otelHeaders: "a=b" }, undefined, cat)
    expect(r.error).toBeUndefined()
    expect(r.warnings.length).toBe(2)
    expect(r.warnings[0]).toStartWith("Warning: --otel-headers can be read by other users")
    expect(r.warnings[1]).toEndWith("Set HF_TOKEN, or save it in Settings.")
    expect(r.warnings.join("")).not.toContain("hf_secret")
    expect(mergeInput(base(), { hfToken: "" }, undefined, cat).warnings).toEqual([])
  })

  test("the Hugging Face token: flag replaces, the file only fills, a new root takes HF_TOKEN", () => {
    const saved = base()
    saved.hfToken = "old"
    const flag = cloneConfig(saved)
    mergeInput(flag, { hfToken: "" }, overrides(`hfToken = "file"`), cat)
    expect(flag.hfToken).toBe("")
    const file = cloneConfig(saved)
    const r = mergeInput(file, {}, overrides(`hfToken = "file"`), cat)
    expect(file.hfToken).toBe("old")
    expect(r.warnings[0]).toStartWith("Warning: the hfToken in the TOML file was not applied")
    const fresh = base()
    mergeInput(fresh, { hfTokenEnv: "env" }, undefined, cat)
    expect(fresh.hfToken).toBe("env")
    const existing = base()
    mergeInput(existing, { hfTokenEnv: "env", existingRoot: true }, undefined, cat)
    expect(existing.hfToken).toBe("")
  })

  test("parallel slots on a small machine warn", () => {
    const cfg = base()
    const r = mergeInput(cfg, { parallel: " AUTO " }, undefined, cat)
    expect([cfg.parallel, r.warnings]).toEqual(["auto", []])
    expect(mergeInput(base(), { parallel: "3", memoryGB: 8 }, undefined, cat).warnings).toEqual([
      "Warning: Setting parallel slots to 3 on a system with only 8 GB VRAM may cause Out-Of-Memory (OOM) crashes."
    ])
  })
})

describe("row rules", () => {
  test("the defaults are valid", () => {
    expect(validateRow(base())).toEqual([])
    expect(check(base(), cat)).toBeUndefined()
  })

  test("every rule", () => {
    const c = base()
    Object.assign(c, {
      root: "r",
      gatewayHost: "a b",
      gatewayPort: 0,
      llmHost: "",
      llmPort: 70000,
      sttHost: "x".repeat(254),
      sttPort: -1,
      ctxSize: 100,
      ctxMode: "x",
      parallel: "5",
      otelEndpoint: "ftp://x",
      otelHeaders: "=",
      otelSampleRatio: 101,
      systemReserve: { percent: 101, minimumGb: 0 },
      acceleratorReserve: { percent: 0, minimumGb: -1 }
    })
    expect(validateRow(c).map((i) => i.path)).toEqual([
      "root",
      "gatewayHost",
      "gatewayPort",
      "llmHost",
      "llmPort",
      "sttHost",
      "sttPort",
      "ctxSize",
      "ctxMode",
      "parallel",
      "otelEndpoint",
      "otelHeaders",
      "otelSampleRatio",
      "memory.systemReserve",
      "memory.acceleratorReserve"
    ])
    const err = check(c, cat)
    expect(err?.message).toStartWith(
      "Invalid LocalBase configuration in r/local-base.db: root: must be an absolute path; "
    )
    expect(err?.message).toEndWith(". Repair the invalid row or run `local-base configure`.")
  })
})

test("publicConfig: key order, secrets left out", () => {
  const c = base()
  c.hfToken = "secret"
  c.parallel = "2"
  c.gatewayPort = 2274
  c.otelEndpoint = "https://otel.example:4318/base"
  const p = publicConfig(c)
  expect(Object.keys(p)).toEqual([...Object.keys(p)].sort())
  expect(JSON.stringify(p)).not.toContain("secret")
  expect(p["parallel"]).toBe(2)
  expect([p["port"], p["llmPort"]]).toEqual([2274, 18000])
  expect(p["hfTokenConfigured"]).toBe(true)
  expect(p["llmModelsDir"]).toBe("/r/models/llm")
  expect(p["observability"]).toEqual({
    enabled: true,
    endpoint: "https://otel.example:4318/base",
    persistedEndpoint: "https://otel.example:4318/base",
    sampleRatio: 1,
    sampler: "parentbased_traceidratio",
    source: "persistent"
  })
  expect(publicConfig(base())["observability"]).toMatchObject({ enabled: false, source: "disabled", endpoint: "" })
  expect(publicConfig(base())["parallel"]).toBe("auto")
})
