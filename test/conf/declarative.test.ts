// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The declarative document: what it refuses, and how one is rendered, planned and laid over what is saved. */
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { compose, type DocValue, parseDocument, planChanges, render } from "../../src/conf/declarative.ts"
import { type Config, emptyConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { cleanUpAfterAll, run, tempDir } from "../store/helpers.ts"

cleanUpAfterAll()

const cat = builtInCatalog()

const CHAT = "qwen3.5-4b-q4_k_m"
const BIG_CHAT = "qwen3.6-35b-a3b-iq4_nl_xl"
const DECISION = "clef-flash-q4_k_m"
const TTS = "qwen3-tts-1.7b-base-q4_k_m"
const EXPERIMENTAL_TTS = "kokoro-82m-v1.0-q8"

const BASE = `# Secrets and process overrides are omitted and preserved on apply.
version = 1

[gateway]
host = "127.0.0.1"
port = 2273

[runtime]
llmHost = "127.0.0.1"
llmPort = 18000
ctxSize = 131072
ctxMode = "auto"
parallel = "auto"
sttHost = "127.0.0.1"
sttPort = 18080

[models]
allowExperimental = false
selectedLlmModels = ["${CHAT}"]
selectedSttModels = ["whisper-base-q8_0"]
selectedTtsModels = []
selectedImageModels = ["dreamshaper-8-lcm"]
selectedVideoModels = []
activeLlmModel = "${CHAT}"
activeSttModel = "whisper-base-q8_0"
activeTtsModel = ""
activeImageModel = "dreamshaper-8-lcm"
activeVideoModel = ""

[memory]

[memory.systemReserve]
percent = 15
minimumGb = 8

[memory.acceleratorReserve]
percent = 10
minimumGb = 2
`

/**
 * The base with settings changed, added or taken out: "gateway.port = 0" and "version = 2" set one, and
 * "-runtime.ctxMode" removes one.
 */
const edited = (...edits: ReadonlyArray<string>): string => {
  const blocks = BASE.trimEnd()
    .split("\n\n")
    .map((block) => block.split("\n"))
  for (const edit of edits) {
    const [, remove, section = "", key = "", rest = ""] = /^(-?)((?:\w+\.)*)("?\w+"?)(.*)$/.exec(edit) ?? []
    const block = section === "" ? blocks[0] : blocks.find((lines) => lines[0] === `[${section.slice(0, -1)}]`)
    if (block === undefined) throw new Error(`no such section: ${edit}`)
    const at = block.findIndex((line) => line.startsWith(`${key} = `))
    if (at >= 0) block.splice(at, 1, ...(remove === "-" ? [] : [key + rest]))
    else block.push(key + rest)
  }
  return blocks.map((lines) => lines.join("\n")).join("\n\n") + "\n"
}

const refusal = (text: string): string => {
  const r = parseDocument(text, cat)
  return Result.isFailure(r) ? r.failure.message : "accepted"
}

const parsed = (text: string): Config => {
  const r = parseDocument(text, cat)
  if (Result.isFailure(r)) throw r.failure
  return r.success
}

const planned = (from: Config | undefined, to: Config, pending = false) => {
  const p = planChanges(from, to, pending, cat)
  if (Result.isFailure(p)) throw p.failure
  return p.success
}

const saved: Config = compose({ ...emptyConfig(), root: "/r", hfToken: "hf_saved" }, parsed(BASE))

describe("refuses", () => {
  const COMPATIBLE = (kind: string) => `must name a catalog ${kind} model with compatible modalities`
  const NOT_SELECTED = "must also be present in its selected model list"
  const EXPERIMENTAL = "model is experimental or unsupported on this platform"
  test.each<[string, ReadonlyArray<string>, string]>([
    ["another version", ["version = 2"], "version: Invalid input: expected 1"],
    ["a version as text", [`version = "1"`], "version: Invalid input: expected 1"],
    ["a space in a host", [`gateway.host = "a b"`], "gateway.host: must not contain whitespace"],
    ["a tab in a host", [`runtime.sttHost = "a\\tb"`], "runtime.sttHost: must not contain whitespace"],
    ["no host", [`gateway.host = ""`], "gateway.host: Too small: expected string to have >=1 characters"],
    [
      "a long host",
      [`runtime.llmHost = "${"a".repeat(254)}"`],
      "runtime.llmHost: Too big: expected string to have <=253 characters"
    ],
    ["a host that isn't text", ["gateway.host = 5"], "gateway.host: Invalid input: expected string, received number"],
    ["port 0", ["gateway.port = 0"], "gateway.port: Too small: expected number to be >=1"],
    ["port 70000", ["gateway.port = 70000"], "gateway.port: Too big: expected number to be <=65535"],
    ["part of a port", ["runtime.llmPort = 1.5"], "runtime.llmPort: Invalid input: expected int, received number"],
    ["a port as text", [`runtime.llmPort = "1"`], "runtime.llmPort: Invalid input: expected number, received string"],
    [
      "an unknown mode",
      [`runtime.ctxMode = "fast"`],
      `runtime.ctxMode: Invalid option: expected one of "auto"|"explicit"`
    ],
    ["no mode", ["-runtime.ctxMode"], `runtime.ctxMode: Invalid option: expected one of "auto"|"explicit"`],
    ["5 slots", ["runtime.parallel = 5"], "runtime.parallel: Invalid input"],
    ["slots as text", [`runtime.parallel = "2"`], "runtime.parallel: Invalid input"],
    ["a small context", ["runtime.ctxSize = 1024"], "runtime.ctxSize: Too small: expected number to be >=2048"],
    [
      "a huge context",
      ["runtime.ctxSize = 3000000000"],
      "runtime.ctxSize: Too big: expected number to be <=2147483647"
    ],
    [
      "101 percent",
      ["memory.systemReserve.percent = 101"],
      "memory.systemReserve.percent: Too big: expected number to be <=100"
    ],
    [
      "infinity",
      ["memory.systemReserve.percent = inf"],
      "memory.systemReserve.percent: Invalid input: expected number, received number"
    ],
    [
      "not a number",
      ["memory.systemReserve.percent = nan"],
      "memory.systemReserve.percent: Invalid input: expected number, received NaN"
    ],
    [
      "a negative reserve",
      ["memory.acceleratorReserve.minimumGb = -1"],
      "memory.acceleratorReserve.minimumGb: Too small: expected number to be >=0"
    ],
    ["an unknown table", ["extra = true"], `input: Unrecognized key: "extra"`],
    ["unknown keys", ["gateway.zzz = 1", "gateway.aaa = 2"], `gateway: Unrecognized keys: "zzz", "aaa"`],
    [
      "an unknown key before it looks at the models",
      ["models.zzz = 1", `models.selectedTtsModels = ["nope"]`],
      `models: Unrecognized key: "zzz"`
    ],
    ["one model as text", [`models.selectedTtsModels = "x"`], "Invalid input: expected array, received string"],
    [
      "a model that isn't text",
      ["models.selectedTtsModels = [1]"],
      "models.selectedTtsModels.0: Invalid input: expected string, received number"
    ],
    ["a repeat", [`models.selectedTtsModels = ["${TTS}", "${TTS}"]`], "selectedTtsModels: must not contain duplicates"],
    [
      "an experimental model",
      [`models.selectedTtsModels = ["${EXPERIMENTAL_TTS}"]`, `models.activeTtsModel = "${EXPERIMENTAL_TTS}"`],
      `models.selectedTtsModels.0: ${EXPERIMENTAL}; models.selectedTtsModels.0: Experimental models require models.allowExperimental = true.; models.activeTtsModel: ${EXPERIMENTAL}`
    ],
    [
      "a model of another kind",
      [`models.selectedTtsModels = ["whisper-base-en-q8_0"]`],
      `models.selectedTtsModels.0: ${COMPATIBLE("tts")}`
    ],
    [
      "an unknown active model",
      [`models.activeTtsModel = "nope"`],
      `models.activeTtsModel: ${COMPATIBLE("tts")}; models.activeTtsModel: ${NOT_SELECTED}`
    ],
    [
      "no active chat model",
      [`models.activeLlmModel = ""`],
      "models.activeLlmModel: Too small: expected string to have >=1 characters"
    ],
    [
      "no chat model",
      ["models.selectedLlmModels = []"],
      `models.selectedLlmModels: Too small: expected array to have >=1 items; models.activeLlmModel: ${NOT_SELECTED}`
    ],
    [
      "a default chat model that isn't selected",
      [`models.defaultLlmModels = ["${CHAT}", "${BIG_CHAT}"]`],
      "models.defaultLlmModels.1: must also be present in selectedLlmModels"
    ],
    [
      "a default that doesn't chat",
      [`models.selectedLlmModels = ["${CHAT}", "${DECISION}"]`, `models.defaultLlmModels = ["${CHAT}", "${DECISION}"]`],
      "models.defaultLlmModels.1: must name a chat model"
    ],
    [
      "a repeated default",
      [`models.defaultLlmModels = ["${CHAT}", "${CHAT}"]`],
      "models.defaultLlmModels: must not contain duplicates"
    ],
    [
      "one default that isn't the active model",
      [`models.selectedLlmModels = ["${CHAT}", "${BIG_CHAT}"]`, `models.defaultLlmModels = ["${BIG_CHAT}"]`],
      "models.defaultLlmModels: a single default must equal activeLlmModel"
    ],
    ["no defaults", ["models.defaultLlmModels = []"], "expected a non-empty array, received array"]
  ])("%s", (_, edits, says) => {
    expect(refusal(edited(...edits))).toEndWith(says)
  })

  test("a document without its tables, naming each", () => {
    const missing = ["gateway", "runtime", "models", "memory"]
    expect(refusal("version = 1")).toBe(
      missing.map((name) => `${name}: Invalid input: expected object, received undefined`).join("; ")
    )
  })

  // What the parser says can name text from the file, and a secret pasted into it.
  test.each(["hf_pasted_secret = ", "[", "= 1"])("%p", (text) => {
    expect(refusal(text)).toBe("Invalid TOML configuration.")
  })
})

describe("a plan", () => {
  test("of the base changes nothing, and it renders as it was written", () => {
    expect(render(saved)).toBe(BASE)
    const unchanged = { changed: false, pendingRestart: false, restartRequired: false, changes: [] }
    expect(planned(saved, parsed(BASE))).toEqual(unchanged)
    expect(planned(saved, parsed(BASE), true)).toEqual({ ...unchanged, pendingRestart: true, restartRequired: true })
  })

  test.each<[ReadonlyArray<string>, ReadonlyArray<readonly [string, DocValue, DocValue]>, boolean]>([
    [
      ["gateway.port = 2274", "memory.systemReserve.percent = 12.5", "runtime.parallel = 2"],
      [
        ["gateway.port", 2273, 2274],
        ["memory.systemReserve.percent", 15, 12.5],
        ["runtime.parallel", "auto", 2]
      ],
      true
    ],
    [
      ["runtime.ctxSize = 32768", `models.selectedTtsModels = ["${TTS}"]`],
      [
        ["models.selectedTtsModels", [], [TTS]],
        ["runtime.ctxSize", 131072, 32768]
      ],
      false
    ],
    [
      ["models.allowExperimental = true", `models.selectedTtsModels = ["${EXPERIMENTAL_TTS}"]`],
      [
        ["models.allowExperimental", false, true],
        ["models.selectedTtsModels", [], [EXPERIMENTAL_TTS]]
      ],
      false
    ]
  ])("of %p names each change, by path, and whether it needs a restart", (edits, changes, restartRequired) => {
    const desired = parsed(edited(...edits))
    const plan = planned(saved, desired)
    expect(plan.changes.map((c) => [c.path, c.before, c.after] as const)).toEqual([...changes])
    expect([plan.changed, plan.restartRequired]).toEqual([true, restartRequired])
    expect(render(desired)).toBe(edited(...edits))
  })

  test("with nothing saved sets everything, and needs a restart", () => {
    const plan = planned(undefined, parsed(BASE))
    const settings = BASE.split("\n").filter((line) => line.includes(" = ")).length - 1
    expect(plan.changes.length).toBe(settings)
    expect(plan.changes.every((c) => c.before === null)).toBe(true)
    expect(plan.restartRequired).toBe(true)
  })

  test("a whole number written as a decimal, a missing allowExperimental and the order of models change nothing", () => {
    const two = `models.selectedLlmModels = ["${CHAT}", "${BIG_CHAT}"]`
    const reversed = `models.selectedLlmModels = ["${BIG_CHAT}", "${CHAT}"]`
    expect(planned(saved, parsed(edited("gateway.port = 2273.0", "-models.allowExperimental"))).changed).toBe(false)
    expect(planned(parsed(edited(two)), parsed(edited(reversed))).changed).toBe(false)
  })
})

test("a document keeps what it doesn't cover, secrets included", () => {
  const next = compose(saved, parsed(edited("gateway.port = 2274")))
  expect(next).toEqual({ ...saved, gatewayPort: 2274 })
  expect(render(next)).not.toContain("hf_saved")
})

describe("the default chat models", () => {
  const both = `models.selectedLlmModels = ["${CHAT}","${BIG_CHAT}"]`
  const list = `models.defaultLlmModels = ["${BIG_CHAT}","${CHAT}"]`

  test("are rendered in their order, and taking the list out clears it", () => {
    const [without, withList] = [parsed(edited(both)), parsed(edited(both, list))]
    expect(render(withList)).toBe(edited(both, list))
    const paths = (plan: ReturnType<typeof planned>) => plan.changes.map((c) => [c.path, c.after, c.activation])
    expect(paths(planned(without, withList))).toEqual([["models.defaultLlmModels", [BIG_CHAT, CHAT], "hot"]])
    expect(paths(planned(withList, without))).toEqual([["models.defaultLlmModels", null, "hot"]])
  })

  test("are the active model alone when there is one", () => {
    expect(parsed(edited(`models.defaultLlmModels = ["${CHAT}"]`)).defaultLlms).toBeUndefined()
  })

  test("are stored, and go when a disabled model leaves one", async () => {
    const st = await run(Store.open(`${tempDir()}/local-base.db`))
    try {
      await run(st.saveConfig(compose(saved, parsed(edited(both, list)))))
      const stored = await run(st.loadConfig())
      expect(stored.defaultLlms).toEqual([BIG_CHAT, CHAT])
      stored.selected["llm"] = [CHAT]
      await run(st.saveConfig(stored))
      expect((await run(st.loadConfig())).defaultLlms).toBeUndefined()
    } finally {
      await run(st.close)
    }
  })
})
