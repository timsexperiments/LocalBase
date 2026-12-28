// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What `configure` takes: its TOML file, its options over that file, and the rules a saved row must meet. */
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { check, defaultConfig, publicConfig, validateRow } from "../../src/conf/conf.ts"
import { mergeInput, notInCatalog, toggleChanged } from "../../src/conf/input.ts"
import { type Overrides, parseOverrides } from "../../src/conf/overrides.ts"
import type { Config } from "../../src/store/config.ts"

const cat = builtInCatalog()
const CHAT = "qwen3.5-4b-q4_k_m"
const BIG_CHAT = "qwen3.6-35b-a3b-iq4_nl_xl"

const settings = (changed: Partial<Config> = {}): Config => ({ ...defaultConfig("/r", 64, cat), ...changed })

const overrides = (text: string): Overrides => {
  const r = parseOverrides(text)
  if (Result.isFailure(r)) throw r.failure
  return r.success
}

/** The settings after an option set and a file are laid over them, and what was said about it. */
const merged = (input: Parameters<typeof mergeInput>[1], file?: string, onto = settings()) => {
  const said = mergeInput(onto, input, file === undefined ? undefined : overrides(file), cat)
  return { cfg: onto, warnings: said.warnings, refused: said.error?.message }
}

describe("the TOML file", () => {
  test("can carry every setting, and a reserve it names starts from its default", () => {
    const texts = {
      root: "/x",
      gatewayHost: "h",
      llmHost: "l",
      sttHost: "s",
      hfToken: "t",
      otelEndpoint: "https://otel.example:4318",
      otelHeaders: "a=b",
      ctxMode: "explicit"
    }
    const numbers = { gatewayPort: 9000, llmPort: 9002, sttPort: 9001, ctxSize: 4096, otelSampleRatio: 50 }
    const lines = Object.entries({ ...texts, ...numbers }).map(([key, value]) => `${key} = ${JSON.stringify(value)}`)
    const file = `${lines.join("\n")}
parallel = 2
selectedLlmModels = ["${CHAT}"]
activeLlmModel = "${CHAT}"
[memory.systemReserve]
percent = 20
[memory.acceleratorReserve]
minimumGb = 4.5`
    expect(overrides(file)).toEqual({
      ...texts,
      ...numbers,
      parallel: "2",
      selected: { llm: [CHAT] },
      active: { llm: CHAT },
      systemReserve: { percent: 20, minimumGb: 8 },
      acceleratorReserve: { percent: 10, minimumGb: 4.5 }
    })
  })

  test.each([
    ["gatewayPort = 2273.5", "gatewayPort: must be an integer from 1 to 65535"],
    ["llmPort = 0", "llmPort: must be an integer from 1 to 65535"],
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
    [`selectedLlmModels = "x"`, "selectedLlmModels: Invalid input: expected array"],
    [`selectedLlmModels = [1]`, "selectedLlmModels: Invalid input: expected string"],
    [`host = "0.0.0.0"`, "host: Ambiguous key: use gatewayHost for the gateway, or llmHost for the chat runtime"],
    ["zeta = 1\nalpha = 2", "alpha: Unrecognized key; zeta: Unrecognized key"]
  ])("%p is refused", (text, want) => {
    const r = parseOverrides(text)
    expect(Result.isFailure(r) ? r.failure.message : "accepted").toBe(want)
  })
})

describe("options", () => {
  test("win over the file, and the file over what is saved", () => {
    const file = `gatewayHost = "file"\nllmHost = "file-llm"\ngatewayPort = 9000\nllmPort = 9001`
    const { cfg, warnings, refused } = merged({ gatewayHost: "flag-host", llmPort: "9100" }, file)
    expect(cfg).toMatchObject({ gatewayHost: "flag-host", llmHost: "file-llm", gatewayPort: 9000, llmPort: 9100 })
    expect([warnings, refused]).toEqual([[], undefined])
  })

  test.each([
    [{ gatewayPort: "x" }, "--port must be an integer"],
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
    expect(merged(input).refused).toBe(want)
  })

  test.each([
    ["the active model stays while it's selected", { models: { llm: [BIG_CHAT, CHAT] } }, CHAT, undefined],
    ["the first of a new selection becomes active", { models: { llm: [BIG_CHAT] } }, BIG_CHAT, undefined],
    [
      "several defaults leave the active model",
      { models: { llm: [BIG_CHAT, CHAT] }, defaultLlms: [BIG_CHAT, CHAT] },
      CHAT,
      [BIG_CHAT, CHAT]
    ],
    [
      "one default is the active model",
      { models: { llm: [BIG_CHAT, CHAT] }, defaultLlms: [BIG_CHAT] },
      BIG_CHAT,
      undefined
    ]
  ])("%s", (_, input, active, defaults) => {
    const { cfg, refused } = merged(input)
    expect([refused, cfg.active["llm"], cfg.defaultLlms]).toEqual([undefined, active, defaults])
  })

  test("that hold a secret warn, without repeating it", () => {
    const { warnings } = merged({ hfToken: "hf_secret", otelHeaders: "a=b" })
    expect(warnings).toEqual([
      expect.stringMatching(/^Warning: --otel-headers can be read by other users/),
      expect.stringMatching(/Set HF_TOKEN, or save it in Settings\.$/)
    ])
    expect(warnings.join()).not.toContain("hf_secret")
  })

  test.each([
    ["an option replaces it, even with nothing", { hfToken: "" }, `hfToken = "file"`, "saved", "", []],
    [
      "a file doesn't, and says so",
      {},
      `hfToken = "file"`,
      "saved",
      "saved",
      [expect.stringContaining("the hfToken in the TOML file was not applied")]
    ],
    ["a new root takes HF_TOKEN", { hfTokenEnv: "env" }, undefined, "", "env", []],
    ["a root that exists doesn't", { hfTokenEnv: "env", existingRoot: true }, undefined, "", "", []]
  ])("the saved Hugging Face token: %s", (_, input, file, saved, want, says) => {
    const { cfg, warnings } = merged(input, file, settings({ hfToken: saved }))
    expect([cfg.hfToken, warnings]).toEqual([want, says])
  })

  test("that ask for many slots warn on a small machine", () => {
    expect(merged({ parallel: " AUTO " })).toMatchObject({ cfg: { parallel: "auto" }, warnings: [] })
    expect(merged({ parallel: "3", memoryGB: 8 }).warnings).toEqual([expect.stringContaining("only 8 GiB VRAM")])
  })
})

describe("a saved row", () => {
  test("of defaults is valid", () => {
    expect([validateRow(settings()), check(settings(), cat)]).toEqual([[], undefined])
  })

  test("is refused for each setting that breaks its rule, and says how to repair it", () => {
    const broken = {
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
      otelSampleRatio: 101
    }
    const row = settings({
      ...broken,
      systemReserve: { percent: 101, minimumGb: 0 },
      acceleratorReserve: { percent: 0, minimumGb: -1 }
    } as Partial<Config>)
    expect(validateRow(row).map((i) => i.path)).toEqual([
      ...Object.keys(broken),
      "memory.systemReserve",
      "memory.acceleratorReserve"
    ])
    expect(check(row, cat)?.message).toMatch(
      /^Invalid LocalBase configuration in r\/local-base\.db: root: must be an absolute path; .*\. Repair the invalid row or run `local-base configure`\.$/
    )
  })
})

test("the public configuration leaves secrets out", () => {
  const shown = publicConfig(
    settings({ hfToken: "PLANTED", otelHeaders: "authorization=PLANTED", otelEndpoint: "https://otel.example/base" })
  )
  expect(JSON.stringify(shown)).not.toContain("PLANTED")
  expect(shown).toMatchObject({
    hfTokenConfigured: true,
    port: 2273,
    llmModelsDir: "/r/models/llm",
    parallel: "auto",
    observability: { enabled: true, endpoint: "https://otel.example/base", source: "persistent" }
  })
  expect(publicConfig(settings({ parallel: "2" }))).toMatchObject({
    parallel: 2,
    observability: { enabled: false, endpoint: "", source: "disabled" }
  })
})

test("models that aren't in the catalog are named, and one of another kind isn't", () => {
  expect(notInCatalog(cat, "llm", ["no-such", CHAT, "whisper-base-q8_0", ""])).toEqual([
    "no-such",
    "whisper-base-q8_0",
    ""
  ])
})

test.each([
  ["", "on", true],
  ["", "off", false],
  ["on", "off", true],
  ["on", "on", false]
] as const)("a toggle going from %p to %p changed: %p", (was, value, want) => {
  expect(toggleChanged(was, value)).toBe(want)
})
