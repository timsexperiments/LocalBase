// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase/configure_merge_test.go: what configure does with each setting given on the command
// line, in a --config file, in both or in neither; and what it refuses.
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { scopedStore } from "../../src/cmd/env.ts"
import { canBeDefaultLlm, ineligible, kindField } from "../../src/conf/conf.ts"
import { type Config, KINDS } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { configuredRoot, runApp, sandbox, run } from "./harness.ts"

const box = sandbox()

const saved = (root: string): Promise<Config> =>
  run(Effect.scoped(Effect.flatMap(scopedStore(Store.open(join(root, "local-base.db"))), (st) => st.loadConfig())))

/** newMergeRoot: a configured scratch root, with no HF_TOKEN in the environment. */
const mergeRoot = async () => {
  process.env["HF_TOKEN"] = ""
  const root = await configuredRoot(box.path())
  return {
    root,
    configure: async (toml: string, ...flags: Array<string>) => {
      const args = ["--root", root, "configure", "--no-create-key"]
      if (toml !== "") {
        const p = box.path("configure.toml")
        mkdirSync(dirname(p), { recursive: true })
        writeFileSync(p, toml, { mode: 0o600 })
        args.push("--config", p)
      }
      return runApp([...args, ...flags])
    },
    saved: () => saved(root)
  }
}

/** The models of a kind configure accepts for selection on this platform, in id order. */
const eligibleIds = (kind: string): Array<string> =>
  builtInCatalog()
    .all()
    .filter((s) => s.kind === kind && (kind !== "llm" || canBeDefaultLlm(s)) && ineligible(s, false) === "")
    .map((s) => s.modelId)
    .sort()

const twoLLMs = (): [string, string] => {
  const ids = eligibleIds("llm")
  expect(ids.length).toBeGreaterThanOrEqual(2)
  return [ids[0] ?? "", ids[1] ?? ""]
}

interface MergeSetting {
  readonly field: string
  readonly read: (c: Config) => string
  readonly flag: ((v: string) => Array<string>) | undefined
  readonly toml: (v: string) => Array<string>
  readonly a: string
  readonly b: string
}

const scalarSettings = (): Array<MergeSetting> => {
  const str = (name: string, key: string, field: string, read: (c: Config) => string, a: string, b: string) => ({
    field,
    read,
    flag: (v: string) => [`--${name}`, v],
    toml: (v: string) => [`${key} = ${JSON.stringify(v)}`],
    a,
    b
  })
  const num = (name: string, key: string, field: string, read: (c: Config) => string, a: string, b: string) => ({
    field,
    read,
    flag: (v: string) => [`--${name}`, v],
    toml: (v: string) => [`${key} = ${v}`],
    a,
    b
  })
  return [
    str("host", "host", "host", (c) => c.host, "127.0.0.2", "127.0.0.3"),
    str("stt-host", "sttHost", "sttHost", (c) => c.sttHost, "127.0.0.4", "127.0.0.5"),
    str("ctx-mode", "ctxMode", "ctxMode", (c) => c.ctxMode, "explicit", "auto"),
    str(
      "otel-endpoint",
      "otelEndpoint",
      "otelEndpoint",
      (c) => c.otelEndpoint,
      "http://127.0.0.1:4318",
      "http://127.0.0.1:4319"
    ),
    str("otel-headers", "otelHeaders", "otelHeaders", (c) => c.otelHeaders, "x-a=1", "x-b=2"),
    // The file's parallel is a number (or "auto"); a quoted number is refused there.
    num("parallel", "parallel", "parallel", (c) => c.parallel, "2", "3"),
    num("port", "port", "port", (c) => String(c.port), "18001", "18002"),
    num("stt-port", "sttPort", "sttPort", (c) => String(c.sttPort), "18003", "18004"),
    num("ctx-size", "ctxSize", "ctxSize", (c) => String(c.ctxSize), "4096", "8192"),
    num("otel-sample-ratio", "otelSampleRatio", "otelSampleRatio", (c) => String(c.otelSampleRatio), "25", "50"),
    // The reserves have no flag: only the file sets them.
    {
      field: "systemReserve",
      read: (c) => String(c.systemReserve.percent),
      flag: undefined,
      toml: (v) => ["[memory.systemReserve]", `percent = ${v}`, "minimumGb = 4"],
      a: "20",
      b: "30"
    },
    {
      field: "acceleratorReserve",
      read: (c) => String(c.acceleratorReserve.percent),
      flag: undefined,
      toml: (v) => ["[memory.acceleratorReserve]", `percent = ${v}`, "minimumGb = 1"],
      a: "12",
      b: "14"
    }
  ]
}

const modelSettings = (): Array<MergeSetting> => {
  const out: Array<MergeSetting> = []
  for (const k of KINDS) {
    // Video's row is the empty selection on every platform, as in Go: its eligibility is per platform.
    const ids = k === "video" ? [] : eligibleIds(k)
    const title = kindField(k)
    const a = ids[0] ?? ""
    const b = ids[1] ?? ""
    const list = (v: string) => (v === "" ? "[]" : `[${JSON.stringify(v)}]`)
    out.push({
      field: "selected",
      read: (c) => (c.selected[k] ?? []).join(","),
      flag: (v) => [`--${k}-models`, v],
      toml: (v) => [`selected${title}Models = ${list(v)}`],
      a,
      b
    })
    if (ids.length > 1) {
      out.push({
        field: "active",
        read: (c) => c.active[k] ?? "",
        flag: (v) => [`--${k}-models`, `${a},${b}`, `--active-${k}`, v],
        toml: (v) => [
          `selected${title}Models = [${JSON.stringify(a)}, ${JSON.stringify(b)}]`,
          `active${title}Model = ${JSON.stringify(v)}`
        ],
        a,
        b
      })
    }
  }
  return out
}

describe("configure_merge_test.go", () => {
  // The flag wins over the file; with neither, the saved value stands.
  for (const s of [...scalarSettings(), ...modelSettings()]) {
    const name = s.flag === undefined ? s.field : `${s.field} ${s.flag("…")[0]}`
    test(`TestConfigureMergesFlagsAndTheConfigFile/${name}`, async () => {
      const m = await mergeRoot()
      const before = s.read(await m.saved())
      expect((await m.configure("")).code).toBe(0)
      expect(s.read(await m.saved())).toBe(before)
      const file = await m.configure(s.toml(s.b).join("\n"))
      expect(file.code).toBe(0)
      expect(s.read(await m.saved())).toBe(s.b)
      if (s.flag === undefined) return
      expect((await m.configure("", ...s.flag(s.a))).code).toBe(0)
      expect(s.read(await m.saved())).toBe(s.a)
      expect((await m.configure(s.toml(s.b).join("\n"), ...s.flag(s.a))).code).toBe(0)
      expect(s.read(await m.saved())).toBe(s.a)
    })
  }

  // Every configuration field the merge sets has a row above or a test named here. Go reads
  // MergeInput's AST; here mergeInput's source (src/conf/input.ts), for `cfg.X = ` and `cfg.X[k] = `.
  test("TestConfigureMergeTableCoversEverySetting", () => {
    const covered = new Map<string, string>([
      ["defaultLlms", "TestConfigureDefaultLLMModels"],
      ["hfToken", "TestConfigureHFToken"],
      ["selected", "TestConfigureMergesFlagsAndTheConfigFile (modelSettings)"],
      [
        "active",
        "TestConfigureMergesFlagsAndTheConfigFile (modelSettings), TestConfigureActiveFallsBackToTheFirstSelected"
      ]
    ])
    for (const s of scalarSettings()) covered.set(s.field, "TestConfigureMergesFlagsAndTheConfigFile")
    const text = readFileSync(resolve(import.meta.dir, "../../src/conf/input.ts"), "utf8")
    const start = text.indexOf("export const mergeInput")
    expect(start).toBeGreaterThan(0)
    const end = text.indexOf("\nexport ", start + 1)
    const body = text.slice(start, end < 0 ? undefined : end)
    const set = new Set([...body.matchAll(/\bcfg\.([A-Za-z]+)(?:\[[^\]]*\])?\s*=[^=]/g)].map((m) => m[1] ?? ""))
    expect(set.size).toBeGreaterThan(5)
    expect([...set].filter((f) => !covered.has(f))).toEqual([])
  })

  test("TestConfigureActiveFallsBackToTheFirstSelected", async () => {
    const [a, b] = twoLLMs()
    const m = await mergeRoot()
    expect((await m.configure("", "--llm-models", `${a},${b}`, "--active-llm", b)).code).toBe(0)
    expect((await m.configure("", "--llm-models", a)).code).toBe(0)
    expect((await m.saved()).active["llm"]).toBe(a)
  })

  test("TestConfigureDefaultLLMModels", async () => {
    const [a, b] = twoLLMs()
    const m = await mergeRoot()
    expect(
      (await m.configure("", "--llm-models", `${a},${b}`, "--active-llm", a, "--default-llm-models", b)).code
    ).not.toBe(0)
    expect((await m.configure("", "--llm-models", `${a},${b}`, "--default-llm-models", b)).code).toBe(0)
    let c = await m.saved()
    expect(c.active["llm"]).toBe(b)
    expect(c.defaultLlms ?? []).toEqual([])
    expect(
      (await m.configure("", "--llm-models", `${a},${b}`, "--active-llm", a, "--default-llm-models", `${b},${a}`)).code
    ).toBe(0)
    c = await m.saved()
    expect(c.active["llm"]).toBe(a)
    expect(c.defaultLlms).toEqual([b, a])
  })

  test("TestConfigureHFToken", async () => {
    const m = await mergeRoot()
    try {
      expect((await m.saved()).hfToken).toBe("")
      let r = await m.configure(`hfToken = "hf_file1"`)
      expect(r.code).toBe(0)
      expect((await m.saved()).hfToken).toBe("hf_file1")
      r = await m.configure(`hfToken = "hf_file2"`)
      expect(r.code).toBe(0)
      expect((await m.saved()).hfToken).toBe("hf_file1")
      expect(r.out).toContain("the hfToken in the TOML file was not applied")
      r = await m.configure(`hfToken = "hf_file1"`)
      expect(r.code).toBe(0)
      expect((await m.saved()).hfToken).toBe("hf_file1")
      expect(r.out).not.toContain("not applied")
      r = await m.configure(`hfToken = "hf_file2"`, "--hf-token", "hf_flag")
      expect(r.code).toBe(0)
      expect((await m.saved()).hfToken).toBe("hf_flag")
      r = await m.configure("", "--hf-token", "")
      expect(r.code).toBe(0)
      expect((await m.saved()).hfToken).toBe("")
      process.env["HF_TOKEN"] = "hf_env"
      r = await m.configure("")
      expect(r.code).toBe(0)
      expect((await m.saved()).hfToken).toBe("")
      const fresh = await configuredRoot(box.path("fresh"))
      expect((await saved(fresh)).hfToken).toBe("hf_env")
    } finally {
      process.env["HF_TOKEN"] = ""
    }
  })

  // What configure refuses, and that a refusal saves nothing.
  const [a, b] = twoLLMs()
  for (const [name, toml, flags, want] of [
    ["no llm models", "", ["--llm-models", ""], "llmModels: Too small"],
    ["an unknown model", "", ["--llm-models", "no-such-model"], "Invalid llm model ids: no-such-model"],
    ["an empty active", "", ["--active-llm", ""], "activeLlm: Too small"],
    [
      "a default not selected",
      "",
      ["--llm-models", a, "--default-llm-models", b],
      "must also be present in selectedLlmModels"
    ],
    [
      "duplicate defaults",
      "",
      ["--llm-models", `${a},${b}`, "--default-llm-models", `${a},${a}`],
      "must not contain duplicates"
    ],
    ["a bad ctx-mode flag", "", ["--ctx-mode", "sometimes"], "ctxMode: Invalid option"],
    ["a bad ctx-mode in the file", `ctxMode = "sometimes"`, [], "ctxMode: Invalid option"],
    ["a bad otel endpoint", "", ["--otel-endpoint", "ftp://x"], "otelEndpoint:"],
    ["bad otel headers", "", ["--otel-headers", "no-equals"], "otelHeaders:"],
    ["a bad parallel flag", "", ["--parallel", "9"], "Invalid parallel value: 9"],
    ["a port out of range", "", ["--port", "70000"], "port"],
    ["a port out of range in file", "port = 70000", [], "port: must be an integer from 1 to 65535"],
    ["a file that isn't TOML", "port = ", [], "Invalid TOML configuration: "],
    ["an unknown key in the file", `colour = "red"`, [], "colour: Unrecognized key"]
  ] as const) {
    test(`TestConfigureRefusesBadInput/${name}`, async () => {
      const m = await mergeRoot()
      const before = await m.saved()
      const r = await m.configure(toml, ...flags)
      expect(r.code).toBe(2)
      expect(r.out).toContain(want)
      expect(await m.saved()).toEqual(before)
    })
  }
})
