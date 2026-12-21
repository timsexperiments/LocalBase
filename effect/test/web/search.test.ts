// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * search_page_test.go, theme_test.go's TestSizeBudgets, settings_permissions_test.go,
 * tray_code_test.go and asset_imports_test.go.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { dirname, join, normalize } from "node:path"
import { PERMISSIONS, type Principal } from "../../src/auth/auth.ts"
import { starterPolicy } from "../../src/auth/policy.ts"
import { isEmbedding } from "../../src/catalog/spec.ts"
import { decodeRun } from "../../src/web/labruns.ts"
import { makeUI } from "../../src/web/ui.ts"
import { REPO } from "../fixture.ts"
import { catalog } from "../runtime/llmtest.ts"
import { type APICall, answer, configWith, get, installedRoot, llmView, mainOf, wrap } from "./harness.ts"

const STATIC = join(REPO, "internal/web/static")

// Budgets, in gzipped bytes (DESIGN §25).
const BUDGET_PAGE_ASSETS = 62 << 10
const BUDGET_PAGE_HTML = 8 << 10
const BUDGET_FONTS = 82 << 10
const BUDGET_CHAT_ASSETS = (86 << 10) + 512

/**
 * zlib (Bun) and Go's compress/flate differ: zlib's best compression comes out about 0.4% larger on
 * these files (app.css: 15,989 against 15,926 bytes). The budgets allow for that much.
 */
const COMPRESSOR_ALLOWANCE = 1.01

const gzipSize = (b: Uint8Array | string): number =>
  Bun.gzipSync(typeof b === "string" ? b : new Uint8Array(b), { level: 9 }).length

/** pageAssets follows a page's stylesheet and scripts, and what those scripts import. */
const pageAssets = (html: string): Set<string> => {
  const seen = new Set<string>()
  const imports = /^\s*(?:import|export)[^;"']*from\s+["'](\.\/[^"']+)["']|^\s*import\s+["'](\.\/[^"']+)["']/gm
  const follow = (name: string) => {
    if (seen.has(name)) return
    seen.add(name)
    if (!name.endsWith(".js")) return
    let b: string
    try {
      b = fs.readFileSync(join(STATIC, name), "utf8")
    } catch {
      return
    }
    for (const m of b.matchAll(imports)) follow(normalize(join(dirname(name), m[1] ?? m[2] ?? "")))
  }
  for (const m of html.matchAll(/\/app\/assets\/([^"?]+\.(?:css|js))/g)) follow(m[1] ?? "")
  return seen
}

describe("search", () => {
  test("TestSearchPage", async () => {
    const chat = "qwen3.5-4b-q4_k_m"
    const embed = "qwen3-embedding-0.6b-q8_0"
    const embed2 = "qwen3-embedding-4b-q4_k_m"
    const cat = await catalog()
    for (const id of [embed, embed2]) {
      const s = cat.byId(id)
      expect([id, s !== undefined && isEmbedding(s)]).toEqual([id, true])
    }
    const starter = starterPolicy("owner@example.com", "https://issuer.example")
    const perms = (role: string) => [...(starter.roles.find((r) => r.name === role)?.permissions ?? [])]
    const cfg = configWith({ llm: [chat, embed] })
    let held = perms("admin")
    const u = makeUI({
      signInEnabled: true,
      principal: () =>
        Effect.sync((): Principal => ({ kind: "browser-session", id: "u", name: "", permissions: held })),
      catalog: cat,
      llm: llmView(cfg),
      rootDir: installedRoot(cat, chat, embed, embed2),
      call: wrap(() => answer(200, `{"data":[]}`))
    })

    const landing = mainOf((await get(u, "/app/studio")).body)
    const card = `<a href="/app/studio/search" class="studio-card">`
    expect(landing).toContain(card)
    expect(landing).toContain("Your own text, searched by meaning.")
    expect(landing.indexOf(card)).toBeGreaterThan(
      landing.indexOf(`<a href="/app/studio/decisions" class="studio-card">`)
    )

    const body = (await get(u, "/app/studio/search")).body
    const main = mainOf(body)
    for (const want of [
      `<h1 id="lab-title" class="page-title">Search</h1>`,
      `data-search`,
      "What would you like to search?",
      ">Paste text<",
      ">Choose a file<",
      "Up to 2,000 passages.",
      "Your text is sent only to your LocalBase to be searched, and nothing is saved. Leaving the page forgets it.",
      "Search and chat share a place on this computer, so the next chat message may take a moment to start.",
      `placeholder="Ask about your text"`,
      `data-open-sheet="search-text"`,
      `id="search-text-title"`,
      ">Your text<",
      ">Clear text<",
      `accept=".txt,.md,text/plain,text/markdown"`,
      `name="model" value="${embed}"`,
      `<h2 id="results-title" class="sr-only">Passages</h2>`
    ])
      expect(main).toContain(want)
    // Only embedding models are offered, and one needs no chooser.
    expect(main).not.toContain(chat)
    expect(main).not.toContain(`data-open-sheet="lab-model"`)
    expect(body).toContain("js/search.js")
    expect(gzipSize(body)).toBeLessThanOrEqual(BUDGET_PAGE_HTML)
    // Each tool loads its own code (§27.2f).
    for (const other of ["js/image.js", "js/video.js", "js/speech.js", "js/transcribe.js", "js/decisions.js"])
      expect(body).not.toContain(other)
    expect((await get(u, "/app/studio/image")).body).not.toContain("js/search.js")

    cfg.selected["llm"] = [chat, embed, embed2]
    const two = mainOf((await get(u, "/app/studio/search")).body)
    expect(two).toContain(`data-open-sheet="lab-model"`)
    expect(two).toContain(embed2)
    expect(two).not.toContain(chat)

    held = perms("member")
    const member = mainOf((await get(u, "/app/studio")).body)
    expect(member).not.toContain(card)
    expect(member).toContain("Not on your account")
    const denied = mainOf((await get(u, "/app/studio/search")).body)
    expect(denied).toContain("Your access does not include search.")
    expect(denied).not.toContain("Ask about your text")

    held = perms("admin")
    cfg.selected["llm"] = [chat]
    const none = mainOf((await get(u, "/app/studio/search")).body)
    expect(none).toContain("No search model yet")
    expect(none).not.toContain("Ask about your text")
    expect(mainOf((await get(u, "/app/studio")).body)).toContain(`href="/app/models/get?filter=embeddings"`)
  })

  test("TestSizeBudgets", async () => {
    const cat = await catalog()
    const cfg = configWith({ llm: ["qwen3.5-4b-q4_k_m", "clef-flash-q4_k_m"], image: ["dreamshaper-8-lcm"] })
    const u = makeUI({ noAuth: true, catalog: cat, llm: llmView(cfg) })
    for (const path of [
      "/app/studio",
      "/app/studio/image",
      "/app/studio/video",
      "/app/studio/speech",
      "/app/studio/transcribe",
      "/app/studio/decisions",
      "/app/studio/search",
      "/app/chat"
    ]) {
      const html = (await get(u, path)).body
      expect([path, gzipSize(html) <= BUDGET_PAGE_HTML * COMPRESSOR_ALLOWANCE]).toEqual([path, true])
      let total = 0
      for (const name of pageAssets(html)) {
        expect([path, name, fs.existsSync(join(STATIC, name))]).toEqual([path, name, true])
        total += gzipSize(fs.readFileSync(join(STATIC, name)))
      }
      const budget = path.startsWith("/app/chat") ? BUDGET_CHAT_ASSETS : BUDGET_PAGE_ASSETS
      expect([path, total, total <= budget * COMPRESSOR_ALLOWANCE]).toEqual([path, total, true])
    }
    let fonts = 0
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name)
        if (e.isDirectory()) walk(p)
        else if (p.endsWith(".woff2")) fonts += fs.statSync(p).size
      }
    }
    walk(join(STATIC, "fonts"))
    expect(fonts).toBeLessThanOrEqual(BUDGET_FONTS)
  })
})

describe("settings and tray", () => {
  test("TestSettingsListsOnlyPermissionsThatDoSomething", async () => {
    const p: Principal = { kind: "browser-session", id: "u", name: "Someone", permissions: [...PERMISSIONS] }
    const u = makeUI({
      signInEnabled: true,
      principal: () => Effect.succeed(p),
      call: wrap(() => answer(200, `{"configured":false,"source":null,"envAvailable":false}`))
    })
    const body = (await get(u, "/app/settings")).body
    expect(body).toContain("Manage models")
    for (const nothing of ["See configuration", "Change configuration"]) expect(body).not.toContain(nothing)
  })

  test("TestTheTrayReadsARunWhoseErrorCodeIsANumber", async () => {
    const image = `{"id":"run_1","target":"/v1/images/generations","status":"failed","label":"Image","error":{"type":"server_error","code":500,"message":"The picture model stopped."}}`
    const chat = `{"id":"run_c","target":"/v1/chat/completions","status":"failed","error":{"type":"exceed_context_size_error","code":400,"message":"the request exceeds the available context size"}}`
    const call: APICall = (_p, method, path) => {
      if (method === "GET" && path === "/_localbase/runs")
        return answer(200, `{"object":"list","data":[${image},${chat}]}`)
      if (method === "GET" && path === "/_localbase/runs/run_1") return answer(200, image)
      return answer(404, `{"error":{"message":"not found"}}`)
    }
    const u = makeUI({ noAuth: true, call: wrap(call) })
    const page = (await get(u, "/app/studio/image")).body
    expect(page).toContain(`<li id="run-run_1"`)
    expect(page).toContain("The picture model stopped.")
    expect((await get(u, "/app/lab/runs/run_1")).body).toContain("The picture model stopped.")
  })

  test("TestARunErrorCodeIsReadAsText", () => {
    for (const [raw, want] of [
      [`"model_unloading"`, "model_unloading"],
      [`400`, "400"],
      [`true`, ""],
      [`{"a":1}`, ""],
      [`null`, ""]
    ] as const) {
      const run = decodeRun(JSON.parse(`{"id":"r","error":{"code":${raw},"message":"m"}}`))
      expect([raw, run?.Error?.Code, run?.Error?.Message]).toEqual([raw, want, "m"])
    }
  })

  test("TestRelativeImportsAreNeverCachedStale", async () => {
    const u = makeUI({ noAuth: true })
    const spec = /(?:from|import\()\s*"\.\/([a-z0-9-]+\.js)"/g
    const seen = new Map<string, string>()
    for (const name of fs.readdirSync(join(STATIC, "js")))
      for (const m of fs.readFileSync(join(STATIC, "js", name), "utf8").matchAll(spec)) seen.set(m[1] ?? "", name)
    expect(seen.size).toBeGreaterThan(0)
    for (const [name, from] of seen) {
      const w = await get(u, "/app/assets/js/" + name)
      const cc = w.headers.get("Cache-Control") ?? ""
      expect([from, name, w.status, cc]).toEqual([from, name, 200, "no-cache"])
    }
  })
})
