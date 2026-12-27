// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The setup each client is given: filled in, valid in its own language, and safe to paste. */
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import {
  baseURLs,
  type Client,
  clientJSON,
  clients,
  find,
  GROUPS,
  ids,
  idsWith,
  InvalidBaseURL,
  KEY_TOKEN,
  MAX_OUTPUT_TOKENS,
  MODEL_TOKEN,
  normalizeBaseURL,
  NOT_RUN_LABEL,
  replaceMarks,
  type Target,
  UNUSABLE
} from "../../src/connect/Connect.ts"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { tempDir } from "../tempDirs.ts"

const LOCAL = "http://127.0.0.1:2273/v1"
const REMOTE = "https://gateway.example/v1"
const LOW = "low-latency"
const everything: Target = { baseURL: REMOTE, model: "some-model", context: 32768, key: "lb_secret" }

const main = (c: Client) => c.snippets.find((s) => s.main)!.text
const textOf = (c: Client) => [c.note, c.presetNote, ...c.snippets.map((s) => s.text)].join("\n")

/** Runs a snippet with every program it could start replaced by one that prints its arguments. */
const runShell = (script: string) => {
  const cwd = tempDir()
  const stubs = ["curl", "aider"].map((name) => `${name}() { printf '%s\\n' "$@"; }; `)
  const silent = ["pip", "npm", "bun"].map((name) => `${name}() { :; }; `)
  const ran = Bun.spawnSync(["sh", "-c", [...stubs, ...silent, script].join("")], { cwd })
  return { exitCode: ran.exitCode, stderr: ran.stderr.toString(), created: fs.readdirSync(cwd) }
}

test.each<[string, Target]>([
  ["nothing but an address", { baseURL: LOCAL }],
  ["a model", { baseURL: LOCAL, model: "some-model", context: 32768 }],
  ["a key", { baseURL: REMOTE, key: "lb_secret" }],
  ["everything", everything]
])("every client given %s has one main snippet, filled in and valid", (_, target) => {
  const all = clients(target)
  expect(all.map((c) => c.id)).toEqual([...ids()])
  for (const c of all) {
    expect(find(c.id, target)).toEqual(c)
    expect(GROUPS).toContain(c.group)
    expect(
      c.snippets.filter((s) => s.main),
      c.id
    ).toHaveLength(1)
    const text = textOf(c)
    expect(text + c.snippets.map((s) => s.path).join(""), c.id).not.toMatch(/@[A-Z]+@/)
    expect(text, c.id).toContain(target.baseURL.replace(/\/v1$/, ""))
    expect(text.includes(KEY_TOKEN), c.id).toBe(target.key === undefined)
    if (c.id !== "open-webui") expect(text.includes(MODEL_TOKEN), c.id).toBe(target.model === undefined)
    for (const s of c.snippets) {
      expect(s.status, c.id).toBe(c.run ? "" : NOT_RUN_LABEL)
      if (s.language === "json") JSON.parse(s.text)
      if (s.language === "sh") expect(runShell(s.text), c.id).toMatchObject({ exitCode: 0, stderr: "" })
      if (s.language === "toml") {
        const provider = { base_url: target.baseURL, wire_api: "responses", env_key: "LOCALBASE_API_KEY" }
        expect(Bun.TOML.parse(s.text)).toMatchObject({
          ...{ model_provider: "localbase", model_providers: { localbase: provider } }
        })
      }
    }
  }
  expect(find("nope", target)).toBeUndefined()
})

test("a hostile model or key stays a value, and runs nothing", () => {
  const hostile = "a'b\"c$(touch x)`id`\\d"
  for (const preset of ["default", LOW] as const) {
    for (const c of clients({ baseURL: LOCAL, model: hostile, key: hostile, preset })) {
      for (const s of c.snippets) {
        if (s.language === "json") JSON.parse(s.text)
        if (s.language === "sh") expect(runShell(s.text), c.id).toMatchObject({ exitCode: 0, created: [] })
      }
    }
  }
  expect(replaceMarks("@X@BASE@ @BASE@BASE@ @base@", { BASE: "b" })).toBe("@Xb bBASE@ @base@")
  expect(replaceMarks("@BASE@", { BASE: "$&@BASE@" })).toBe("$&@BASE@")
})

test("the fixed text names no model", () => {
  const shown = [...clients({ baseURL: LOCAL }), ...clients({ baseURL: LOCAL, preset: LOW })]
  const text = [...shown.map((c) => c.name + c.docs + textOf(c)), ...UNUSABLE.map((u) => u.name + u.why)].join("\n")
  const catalog = builtInCatalog().models.flatMap((m) => [m.modelId, m.family])
  for (const name of [...catalog, "gpt-", "claude", "llama", "gemini", "qwen", "mistral", "recommended"]) {
    expect(text.toLowerCase()).not.toContain(name.toLowerCase())
  }
})

const OTHERS = "other addresses"
test.each<[string, string, boolean, ReadonlyArray<string>, string]>([
  ["127.0.0.1:2273", "", false, [LOCAL], ""],
  ["localhost:2273", "", false, ["http://localhost:2273/v1"], ""],
  ["[::1]:2273", "", false, ["http://[::1]:2273/v1"], ""],
  ["0.0.0.0:2273", "", false, [LOCAL], OTHERS],
  ["[::]:2273", "", false, [LOCAL], OTHERS],
  [":2273", "", false, [LOCAL], OTHERS],
  ["192.168.1.5:2273", "", false, ["http://192.168.1.5:2273/v1"], ""],
  ["127.0.0.1:2273", "https://gateway.example", false, [LOCAL, REMOTE], ""],
  ["127.0.0.1:2273", "https://gateway.example", true, [LOCAL, REMOTE], "Cloudflare Access"],
  ["nonsense", "https://gateway.example", false, [REMOTE], ""]
])("a gateway on %s, published at %p (behind Access: %p), is reached at %j", (listen, origin, access, urls, note) => {
  const found = baseURLs(listen, origin, access)
  expect(found.map((b) => b.url)).toEqual([...urls])
  const notes = found.map((b) => b.note).join("")
  if (note === "") expect(notes).toBe("")
  else expect(notes).toContain(note)
})

test.each([
  ["https://gateway.example", REMOTE],
  ["https://gateway.example/v1/", REMOTE],
  ["HTTPS://Gateway.Example:443", REMOTE],
  ["http://127.0.0.1:9/ai", "http://127.0.0.1:9/ai/v1"],
  [" http://[::1]:2273 ", "http://[::1]:2273/v1"],
  ["http://x/a b", "http://x/a%20b/v1"],
  ...[
    ...["", "gateway.example", "ftp://gateway.example", "https:gateway.example", "http:///v1", "https://x\ny"],
    ...["https://user:pw@gateway.example", "https://gateway.example?x=1", "https://gateway.example#top"],
    ...["https://gateway.example:port", "https://x:1:2", "https://ex[ample.com", "https://[1.2.3.4]:80"]
  ].map((address): [string, undefined] => [address, undefined])
])("the base URL %j is %p", (address, url) => {
  const read = normalizeBaseURL(address)
  if (url === undefined) expect(read).toBeInstanceOf(InvalidBaseURL)
  else expect(read).toBe(url)
})

describe("the context size", () => {
  const limitOf = (context: number) =>
    JSON.parse(main(find("opencode", { baseURL: LOCAL, model: "m", context })!)).provider.localbase.models.m.limit

  test("leaves a client room for its answer", () => {
    expect(limitOf(2048)).toEqual({ context: 2048, output: 1024 })
    expect(limitOf(262144).output).toBe(MAX_OUTPUT_TOKENS)
  })

  test.each([
    ["opencode", true],
    ["curl", false]
  ])("is used by %s: %p, though a port has the same digits", (id, used) => {
    expect(find(id, { baseURL: "http://127.0.0.1:8080/v1", model: "m", context: 8080 })?.usesContext).toBe(used)
  })
})

test("a client as JSON leaves out what is empty", () => {
  const keys = (id: string) => {
    const json = clientJSON(find(id, everything)!)
    return [Object.keys(json), Object.keys(json.snippets[0]!)]
  }
  const client = ["id", "name", "group", "docs", "run", "snippets"]
  const snippet = ["label", "language", "text", "main"]
  expect(keys("cline")).toEqual([client, [...snippet, "fields", "status"]])
  expect(keys("curl")).toEqual([client, snippet])
  expect(clientJSON(find("curl", everything)!).docs).toBe("https://gateway.example/openapi.json")
})

test("low latency changes only the clients that can carry it, and only when asked for", () => {
  expect(idsWith("default")).toEqual(ids())
  expect(clients({ ...everything, preset: "default" })).toEqual(clients(everything))
  for (const plain of clients(everything)) {
    const low = find(plain.id, { ...everything, preset: LOW })!
    const can = idsWith(LOW).includes(plain.id)
    expect(plain.presets, plain.id).toEqual(can ? ["default", LOW] : ["default"])
    expect([plain.preset, plain.presetNote], plain.id).toEqual(["default", ""])
    if (!can) expect(low, plain.id).toEqual(plain)
    else expect([low.preset, low.presetNote === "", low.note], plain.id).toEqual([LOW, false, plain.note])
  }
  const model = (preset: "default" | typeof LOW) =>
    JSON.parse(main(find("opencode", { ...everything, preset })!)).provider.localbase.models["some-model"]
  expect(model(LOW)).toEqual({
    ...model("default"),
    options: { chat_template_kwargs: { enable_thinking: false } }
  })
  expect(model("default").options).toBeUndefined()
  expect(find("codex", { ...everything, preset: LOW })!.snippets).toEqual(find("codex", everything)!.snippets)
  expect(Bun.TOML.parse(main(find("codex", everything)!))).toMatchObject({
    ...{ model_reasoning_effort: "none", model_context_window: 32768 }
  })
})
