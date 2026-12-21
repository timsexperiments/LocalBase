// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
  replaceMarks,
  NOT_RUN_LABEL,
  type Target,
  UNUSABLE
} from "../../src/connect/Connect.ts"
import { REPO } from "../fixture.ts"

const targets: Record<string, Target> = {
  "nothing known": { baseURL: "http://127.0.0.1:2273/v1" },
  model: { baseURL: "http://127.0.0.1:2273/v1", model: "some-model", context: 32768 },
  key: { baseURL: "https://gateway.example/v1", key: "lb_secret" },
  everything: { baseURL: "https://gateway.example/v1", model: "some-model", context: 8192, key: "lb_secret" }
}

const unfilled = /@[A-Z]+@/

const allText = (c: Client) => [c.note, ...c.snippets.map((s) => s.text)]

const shSyntaxError = (text: string): string | undefined => {
  const r = Bun.spawnSync(["sh", "-n", "-c", text])
  return r.exitCode === 0 ? undefined : r.stderr.toString() + r.stdout.toString()
}

const isJSON = (text: string) => {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

describe("connect", () => {
  test("renders every client", () => {
    expect(ids().length).toBeGreaterThan(0)
    for (const [name, target] of Object.entries(targets)) {
      const seen = new Set<string>()
      for (const c of clients(target)) {
        const where = `${name}/${c.id}`
        expect(seen.has(c.id), `${where} twice`).toBe(false)
        seen.add(c.id)
        expect(c.name, where).not.toBe("")
        expect(c.docs, where).not.toBe("")
        expect(GROUPS, where).toContain(c.group)
        let mains = 0
        for (const s of c.snippets) {
          if (s.main) mains++
          expect(s.label, where).not.toBe("")
          expect(s.text, where).not.toBe("")
          expect(unfilled.exec(s.text + c.note + s.path), `${where}: a mark is left`).toBeNull()
          if (s.language === "toml")
            expect(Bun.TOML.parse(s.text)).toMatchObject({
              model_provider: "localbase",
              model_providers: {
                localbase: { base_url: target.baseURL, wire_api: "responses", env_key: "LOCALBASE_API_KEY" }
              }
            })
          if (s.language === "json") expect(isJSON(s.text), `${where}: not JSON\n${s.text}`).toBe(true)
          if (s.language === "sh") expect(shSyntaxError(s.text), `${where}: not valid sh\n${s.text}`).toBeUndefined()
        }
        expect(mains, `${where}: one main snippet, for the CLI's stdout`).toBe(1)
        const text = allText(c).join("\n")
        expect(
          text.includes(target.baseURL) || text.includes(target.baseURL.replace(/\/v1$/, "")),
          `${where}: the base URL is missing`
        ).toBe(true)
        // The key is the token, or the variable, until there is a key, and then it
        // never coexists with the token.
        if (target.key) expect(text.includes(KEY_TOKEN), `${where}: the token is left beside a real key`).toBe(false)
        else expect(text.includes(KEY_TOKEN), `${where}: nowhere to put the key`).toBe(true)
        if (!target.model && c.id !== "open-webui") {
          // open-webui reads /v1/models
          expect(text.includes(MODEL_TOKEN), `${where}: nowhere to put the model`).toBe(true)
        }
      }
    }
  })

  // Changing this list means having run the client, against a gateway, with the snippet as printed.
  test("clients say whether they were run", () => {
    const run = ["curl", "python", "javascript", "ai-sdk", "codex"]
    for (const c of clients(targets["everything"]!)) {
      expect(c.run, c.id).toBe(run.includes(c.id))
      for (const s of c.snippets) expect(s.status, `${c.id}, ${s.label}`).toBe(c.run ? "" : NOT_RUN_LABEL)
    }
  })

  // Copy never names a model: the id is data, chosen by the person (DESIGN §30.3).
  test("no model named in fixed copy", () => {
    const fixed: Array<string> = []
    for (const c of clients({ baseURL: "http://127.0.0.1:2273/v1" })) fixed.push(c.name, c.docs, ...allText(c))
    for (const c of clients({ baseURL: "http://127.0.0.1:2273/v1", preset: "low-latency" }))
      fixed.push(c.presetNote, ...allText(c))
    for (const l of UNUSABLE) fixed.push(l.name, l.why)
    const text = fixed.join("\n").toLowerCase()
    // Every catalog entry, built in and former (catalog.LoadWithFormer).
    const entries = readdirSync(join(REPO, "internal/catalog/data"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".json"))
      .map((f) => JSON.parse(readFileSync(join(REPO, "internal/catalog/data", f), "utf8")) as Record<string, unknown>)
    expect(entries.length).toBeGreaterThan(0)
    for (const e of entries) {
      if (typeof e["modelId"] === "string") expect(text, e["modelId"]).not.toContain(e["modelId"].toLowerCase())
      if (typeof e["family"] === "string" && e["family"] !== "") {
        expect(text, e["family"]).not.toContain(e["family"].toLowerCase())
      }
    }
    for (const name of ["gpt-", "claude", "llama", "gemini", "qwen", "mistral", "best model", "recommended"]) {
      expect(text).not.toContain(name)
    }
  })

  // A strange value stays a value: broken JSON and shell commands are the failures.
  test("strange values stay values", () => {
    const hostile = "a'b\"c$(touch x)`id`\\d"
    const dir = mkdtempSync(join(tmpdir(), "localbase-connect-"))
    try {
      for (const c of [
        ...clients({ baseURL: "http://127.0.0.1:2273/v1", model: hostile, key: hostile }),
        ...clients({ baseURL: "http://127.0.0.1:2273/v1", model: hostile, key: hostile, preset: "low-latency" })
      ]) {
        for (const s of c.snippets) {
          if (s.language === "json") expect(isJSON(s.text), `${c.id}\n${s.text}`).toBe(true)
          if (s.language === "sh") {
            // Nothing it is handed may execute. Shadow every command it could run.
            const script =
              `curl() { printf '%s\\n' "$@"; }; aider() { printf '%s\\n' "$@"; }; pip() { :; }; npm() { :; }; bun() { :; }; ` +
              s.text
            const r = Bun.spawnSync(["sh", "-c", script], { cwd: dir })
            expect(r.exitCode, `${c.id}: ${r.stderr.toString()}\n${s.text}`).toBe(0)
          }
        }
      }
      expect(readdirSync(dir)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test.each([
    { name: "loopback", listen: "127.0.0.1:2273", want: ["http://127.0.0.1:2273/v1"] },
    { name: "localhost", listen: "localhost:2273", want: ["http://localhost:2273/v1"] },
    { name: "ipv6 loopback", listen: "[::1]:2273", want: ["http://[::1]:2273/v1"] },
    { name: "wildcard", listen: "0.0.0.0:2273", want: ["http://127.0.0.1:2273/v1"], note: "other addresses" },
    { name: "ipv6 wildcard", listen: "[::]:2273", want: ["http://127.0.0.1:2273/v1"], note: "other addresses" },
    { name: "empty host", listen: ":2273", want: ["http://127.0.0.1:2273/v1"], note: "other addresses" },
    { name: "lan only", listen: "192.168.1.5:2273", want: ["http://192.168.1.5:2273/v1"] },
    {
      name: "public",
      listen: "127.0.0.1:2273",
      origin: "https://gateway.example",
      want: ["http://127.0.0.1:2273/v1", "https://gateway.example/v1"]
    },
    {
      name: "behind Access",
      listen: "127.0.0.1:2273",
      origin: "https://gateway.example",
      edge: true,
      want: ["http://127.0.0.1:2273/v1", "https://gateway.example/v1"],
      note: "Cloudflare Access"
    },
    {
      name: "not an address",
      listen: "nonsense",
      origin: "https://gateway.example",
      want: ["https://gateway.example/v1"]
    }
  ] as Array<{
    name: string
    listen: string
    origin?: string
    edge?: boolean
    want: ReadonlyArray<string>
    note?: string
  }>)("baseURLs: $name", (c) => {
    const got = baseURLs(c.listen, c.origin ?? "", c.edge ?? false)
    expect(got.map((b) => b.url)).toEqual([...c.want])
    for (const b of got) expect(b.label).not.toBe("")
    const notes = got.map((b) => b.note).join("")
    if (c.note !== undefined) expect(notes).toContain(c.note)
    else expect(notes).toBe("")
  })

  test.each([
    ["https://gateway.example", "https://gateway.example/v1"],
    ["https://gateway.example/", "https://gateway.example/v1"],
    ["https://gateway.example/v1", "https://gateway.example/v1"],
    ["https://gateway.example/v1/", "https://gateway.example/v1"],
    ["http://127.0.0.1:9/ai", "http://127.0.0.1:9/ai/v1"],
    [" http://[::1]:2273 ", "http://[::1]:2273/v1"],
    ["HTTPS://Gateway.Example:443", "https://Gateway.Example:443/v1"],
    ["http://x/a b", "http://x/a%20b/v1"],
    ["ftp://gateway.example", ""],
    ["gateway.example", ""],
    ["https://user:pw@gateway.example", ""],
    ["https://gateway.example?x=1", ""],
    ["https://gateway.example#top", ""],
    ["https://gateway.example:port", ""],
    ["http:///v1", ""],
    ["", ""],
    // Checked against Go 1.26.11's url.Parse.
    ["https://ex[ample.com", ""],
    ["https://a[::1]", ""],
    ["https://[example]", ""],
    ["https://[1.2.3.4]:80", ""],
    ["https://[::ffff:1.2.3.4]", "https://[::ffff:1.2.3.4]/v1"],
    ["https://[fe80::1%25en0]:80", "https://[fe80::1%en0]:80/v1"],
    ["https://[fe80::1%25]", ""],
    ["https://[1::2::3]", ""],
    ["https://x:1:2", ""],
    ["https://ex%41.com", ""],
    ["https://ex%C3%A9.com", "https://exé.com/v1"],
    ["https://x/a%FF^", "https://x/a%FF%5E/v1"],
    ["https://x/a%4", ""],
    ["\ufeffhttps://x", ""],
    ["\u0085https://x\u3000", "https://x/v1"]
  ])("normalizeBaseURL %j", (input, want) => {
    const got = normalizeBaseURL(input)
    if (want === "") expect(got).toBeInstanceOf(InvalidBaseURL)
    else expect(got).toBe(want)
  })

  // strings.NewReplacer matches only the marks it knows, so an unknown one does not hide the next.
  test("replaceMarks", () => {
    expect(replaceMarks("@X@BASE@ @BASE@BASE@ @base@", { BASE: "b" })).toBe("@Xb bBASE@ @base@")
    expect(replaceMarks("@BASE@", { BASE: "$&@BASE@" })).toBe("$&@BASE@")
  })

  test("find", () => {
    const target = { baseURL: "http://127.0.0.1:2273/v1", model: "m" }
    for (const id of ids()) expect(find(id, target)?.id).toBe(id)
    expect(find("nope", target)).toBeUndefined()
  })

  // Budgets stay sane for what a client does with them.
  test("context figures", () => {
    const limit = (context: number) => {
      const c = find("opencode", { baseURL: "http://x/v1", model: "m", context })!
      const main = c.snippets.find((s) => s.main)!
      const doc = JSON.parse(main.text) as {
        provider: Record<string, { models: Record<string, { limit: { context: number; output: number } }> }>
      }
      return doc.provider["localbase"]!.models["m"]!.limit
    }
    expect(limit(2048)).toEqual({ context: 2048, output: 1024 })
    expect(limit(262144).output).toBe(MAX_OUTPUT_TOKENS)
  })

  // A client whose template holds @CONTEXT@ says so; one whose doesn't, doesn't. The figure
  // itself is no clue: a port or a version can have the same digits.
  test.each([
    ["opencode", true],
    ["zed", true],
    ["curl", false],
    ["python", false]
  ] as const)("usesContext %s", (id, want) => {
    expect(find(id, { baseURL: "http://127.0.0.1:8080/v1", model: "m", context: 8080 })?.usesContext).toBe(want)
  })

  test("JSON has Go's shape", () => {
    const c = find("cline", targets["everything"]!)!
    const j = clientJSON(c)
    expect(Object.keys(j)).toEqual(["id", "name", "group", "docs", "run", "snippets"])
    expect(Object.keys(j.snippets[0]!)).toEqual(["label", "language", "text", "main", "fields", "status"])
    const curl = clientJSON(find("curl", targets["everything"]!)!)
    expect(curl.docs).toBe("https://gateway.example/openapi.json")
    expect(Object.keys(curl.snippets[0]!)).toEqual(["label", "language", "text", "main"])
  })

  // Low latency is opt-in, and only where the client's own configuration can carry it.
  describe("presets", () => {
    const t: Target = { baseURL: "http://127.0.0.1:2273/v1", model: "m", context: 32768 }
    const main = (c: Client) => c.snippets.find((s) => s.main)!.text
    type OpenCode = {
      provider: Record<
        string,
        {
          models: Record<
            string,
            { name: string; limit: { context: number; output: number }; options?: Record<string, unknown> }
          >
        }
      >
    }
    const opencodeModel = (c: Client) => (JSON.parse(main(c)) as OpenCode).provider["localbase"]!.models["m"]!

    test("the compatible clients", () => {
      expect(idsWith("low-latency")).toEqual(["codex", "opencode"])
      expect(idsWith("default")).toEqual(ids())
      for (const c of clients(t)) {
        expect(c.presets[0], c.id).toBe("default")
        expect(c.presets.includes("low-latency"), c.id).toBe(idsWith("low-latency").includes(c.id))
      }
    })

    test("default is what no preset gives, and asks for nothing new", () => {
      expect(clients({ ...t, preset: "default" })).toEqual(clients(t))
      for (const c of clients(t)) {
        expect(c.preset, c.id).toBe("default")
        expect(c.presetNote, c.id).toBe("")
      }
      // opencode's default is the provider block it always printed: no request options.
      expect(opencodeModel(find("opencode", t)!)).toEqual({ name: "m", limit: { context: 32768, output: 4096 } })
    })

    test("opencode asks the template not to think, and keeps its limits", () => {
      const c = find("opencode", { ...t, preset: "low-latency" })!
      expect(c.preset).toBe("low-latency")
      expect(c.presetNote).toContain("enable_thinking")
      expect(c.usesContext).toBe(true)
      expect(opencodeModel(c)).toEqual({
        name: "m",
        limit: { context: 32768, output: 4096 },
        options: { chat_template_kwargs: { enable_thinking: false } }
      })
      // Everything else as in the default.
      const d = find("opencode", t)!
      expect(c.snippets.map((s) => [s.label, s.path, s.language, s.main])).toEqual(
        d.snippets.map((s) => [s.label, s.path, s.language, s.main])
      )
      expect(c.note).toBe(d.note)
    })

    test("codex already asks for no reasoning, so its snippets do not change", () => {
      const low = find("codex", { ...t, preset: "low-latency" })!
      const d = find("codex", t)!
      expect(low.snippets).toEqual(d.snippets)
      expect(low.preset).toBe("low-latency")
      expect(low.presetNote).toContain("changes nothing")
      expect(Bun.TOML.parse(main(d))).toMatchObject({ model_reasoning_effort: "none", model_context_window: 32768 })
    })

    test("a client without the preset renders its default", () => {
      for (const id of ids().filter((id) => !idsWith("low-latency").includes(id))) {
        const c = find(id, { ...t, preset: "low-latency" })!
        expect(c.preset, id).toBe("default")
        expect(c.presetNote, id).toBe("")
        expect(c.snippets, id).toEqual(find(id, t)!.snippets)
      }
    })

    test("JSON keeps Go's shape", () => {
      for (const id of idsWith("low-latency")) {
        expect(Object.keys(clientJSON(find(id, { ...t, preset: "low-latency" })!))).toEqual(
          Object.keys(clientJSON(find(id, t)!))
        )
      }
    })
  })

  test("values are escaped as Go's encoding/json does", () => {
    const c = find("opencode", { baseURL: "http://x/v1", model: "<a&b> " })!
    expect(c.snippets.find((s) => s.main)!.text).toContain('"\\u003ca\\u0026b\\u003e\\u2028"')
  })
})
