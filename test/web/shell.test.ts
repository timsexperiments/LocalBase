// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The tab bar, sidebar, More sheet, account menu and the pages' shared look. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { join } from "node:path"
import type { Principal } from "../../src/auth/auth.ts"
import { emptyConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import type { Deps } from "../../src/web/core.ts"
import { section } from "../../src/web/funcs.ts"
import { makeUI, type WebUI } from "../../src/web/ui.ts"
import { StepHost, catalog, controller, tempDir } from "../runtime/llmtest.ts"
import { type APICall, answer, get, llmView, mainOf, post, wrap } from "./harness.ts"

/** shellUI renders every page: a scratch store, the built-in catalog, an idle LLM view, a memory controller. */
const shellUI = async (p: (() => Principal) | undefined, logoutURL: string, call?: APICall): Promise<WebUI> => {
  const dir = tempDir()
  const st = await Effect.runPromise(Store.open(join(dir, "local-base.db")))
  const d: Deps = {
    noAuth: p === undefined,
    call: wrap(call ?? (() => answer(200, "{}"))),
    catalog: await catalog(),
    store: st,
    llm: llmView(emptyConfig()),
    rootDir: dir,
    logoutURL,
    memory: controller(new StepHost(48)),
    ...(p === undefined ? {} : { signInEnabled: true, principal: () => Effect.sync(p) })
  }
  return makeUI(d)
}

const count = (s: string, sub: string) => s.split(sub).length - 1
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

describe("shell", () => {
  test("marks each page's place in the navigation", () => {
    for (const [page, want] of Object.entries({
      chat: "chat",
      library: "models",
      get: "models",
      details: "models",
      import: "models",
      backends: "models",
      lab: "studio",
      studio: "studio",
      running: "running",
      voices: "more",
      settings: "more",
      admin: "more"
    }))
      expect([page, section(page)]).toEqual([page, want])
  })

  test("has the shared navigation on every page", async () => {
    const u = await shellUI(undefined, "")
    for (const [path, current] of Object.entries({
      "/app/chat": "Chat",
      "/app/models": "Models",
      "/app/models/get": "Models",
      "/app/models/running": "Running",
      "/app/studio": "Studio",
      "/app/studio/image": "Studio",
      "/app/voices": "",
      "/app/settings": "",
      "/app/admin": ""
    })) {
      const w = await get(u, path)
      expect([path, w.status]).toEqual([path, 200])
      const tabs = /<nav class="tabbar" aria-label="Primary">([\s\S]*?)<\/nav>/.exec(w.body)?.[1]
      if (tabs === undefined) throw new Error(`${path}: no tab bar`)
      for (const label of [">Chat<", ">Models<", ">Studio<", ">Running<", ">More"])
        expect([path, tabs.includes(label)]).toEqual([path, true])
      expect([path, count(tabs, `aria-current="page"`)]).toEqual([path, current === "" ? 0 : 1])
      if (current !== "") expect(tabs).toMatch(new RegExp(`aria-current="page" aria-label="${current}">`))
      else expect(tabs).toContain(`data-active>`)
      for (const want of [
        `<aside class="sidebar"`,
        `<dialog id="more-sheet" class="sheet"`,
        `data-open-sheet="more-sheet" aria-haspopup="dialog"`,
        `popovertarget="account-menu"`,
        "js/shell.js",
        `data-run-pill="sidebar"`,
        `data-run-pill="dock"`
      ])
        expect([path, w.body.includes(want)]).toEqual([path, true])
      expect(w.body).not.toContain(`aria-label="Sections"`)
    }
  })

  test("resizes for the keyboard and allows zoom", async () => {
    const u = await shellUI(undefined, "")
    for (const path of [
      "/app/chat",
      "/app/models",
      "/app/studio",
      "/app/studio/image",
      "/app/voices",
      "/app/settings",
      "/app/admin"
    ]) {
      const body = (await get(u, path)).body
      expect([path, body.includes("interactive-widget=resizes-content")]).toEqual([path, true])
      expect([path, body.includes("maximum-scale") || body.includes("user-scalable")]).toEqual([path, false])
    }
    expect((await get(u, "/app/chat")).body).toContain(`id="composer" aria-label="Message composer" data-docked`)
  })

  test("shows Admin only to someone who can open it", async () => {
    let p: Principal = { kind: "browser-session", id: "u", name: "Émile", permissions: ["models:read"] }
    const u = await shellUI(() => p, "https://edge.example/logout")
    const body = (await get(u, "/app/models")).body
    expect(body).not.toContain(`href="/app/admin"`)
    expect(count(body, `data-logout data-logout-url="https://edge.example/logout"`)).toBe(2)
    expect(body).toContain(`<span aria-hidden="true" class="avatar">É</span>`)
    expect(body).toContain("Signed in as <span")
    p = { ...p, permissions: [...p.permissions, "keys:read"] }
    expect(count((await get(u, "/app/models")).body, `href="/app/admin"`)).toBe(2)
    expect((await get(await shellUI(undefined, ""), "/app/models")).body).not.toContain("data-logout")
  })

  test("switches between the model pages", async () => {
    const u = await shellUI(undefined, "")
    for (const [path, current] of Object.entries({ "/app/models": "Library", "/app/models/get": "Get models" })) {
      const re = new RegExp(
        `<nav aria-label="Models" class="segmented[^"]*">[\\s\\S]*?aria-current="page">${escapeRe(current)}</a>`
      )
      expect([path, re.test((await get(u, path)).body)]).toEqual([path, true])
    }
    expect((await get(u, "/app/studio")).body).not.toContain(`<nav aria-label="Models"`)
  })

  test("shows no navigation when signed out", async () => {
    const u = makeUI({})
    const rec = await get(u, "/app/models")
    expect(rec.status).toBe(401)
    expect(rec.body).not.toContain(`class="tabbar"`)
    expect(rec.body).not.toContain(`class="sidebar"`)
    expect(rec.body).toContain("Browser sign-in is not set up")
  })

  test("has chat's sheets", async () => {
    const body = (await get(await shellUI(undefined, ""), "/app/chat")).body
    for (const want of [
      `<dialog id="model-picker" aria-labelledby="picker-title" class="sheet`,
      `<dialog id="generation" aria-labelledby="generation-title" class="sheet`,
      `class="icon-btn min-[1100px]:hidden" data-open-drawer`,
      `aria-label="Open chats"`,
      `data-stop hidden aria-label="Stop generation"`
    ])
      expect(body).toContain(want)
  })

  test("lists what is loaded now", async () => {
    const main = mainOf((await get(await shellUI(undefined, ""), "/app/models/running")).body)
    for (const want of [
      `<h1 id="running-title" class="page-title">Running</h1>`,
      `id="memory-title"`,
      `data-announce="Nothing is loaded." data-announce-into="running-status"`,
      `<p id="running-status" class="sr-only" role="status" aria-live="polite"></p>`,
      "Nothing loaded"
    ])
      expect(main).toContain(want)
    expect(main.indexOf(`id="running-status"`)).toBeLessThan(main.indexOf(`id="running-live"`))
  })

  test("unloads a model and says what happened", async () => {
    for (const c of [
      {
        status: 200,
        body: `{"unloaded":true,"memoryFreedBytes":4200000000}`,
        want: "Freed 4.2 GB. Its files stay installed."
      },
      {
        status: 409,
        body: `{"error":{"code":"model_busy","in_flight":2,"message":"busy"}}`,
        want: "It’s busy with 2 requests. Try again when they finish."
      },
      {
        status: 404,
        body: `{"error":{"code":"model_not_loaded","message":"x"}}`,
        want: "It was already out of memory."
      },
      { status: 404, body: `404 page not found`, want: "This LocalBase can’t free a model’s memory yet." },
      {
        status: 403,
        body: `{"error":{"code":"forbidden","message":"Missing models:manage."}}`,
        want: "Missing models:manage."
      }
    ]) {
      let path = ""
      const u = await shellUI(undefined, "", (_p, method, p) => {
        // Drawing the page afterwards also reads the host.
        if (method !== "POST") return answer(200, "{}")
        path = method + " " + p
        return answer(c.status, c.body)
      })
      const body = (await post(u, "/app/models/unload/qwen3.5-4b-q4_k_m", {})).body
      expect([c.body, path]).toEqual([c.body, "POST /_localbase/models/qwen3.5-4b-q4_k_m/unload"])
      expect(body).toContain(c.want)
      expect(body).toContain(`data-announce="${c.want}`)
    }
    const running = (await get(await shellUI(undefined, ""), "/app/models/running")).body
    if (running.includes(`data-open-sheet="unload-sheet"`))
      expect(running).toContain("Anything running on it finishes first")
    const p: Principal = { kind: "browser-session", id: "u", name: "", permissions: ["models:read"] }
    expect((await get(await shellUI(() => p, ""), "/app/models/running")).body).not.toContain("/app/models/unload/")
  })

  test("gives pages one look", async () => {
    const u = await shellUI(undefined, "")
    for (const path of [
      "/app/models",
      "/app/models/get",
      "/app/models/running",
      "/app/studio",
      "/app/studio/image",
      "/app/voices",
      "/app/settings",
      "/app/admin?section=people",
      "/app/admin?section=access",
      "/app/admin?section=keys"
    ]) {
      const main = mainOf((await get(u, path)).body)
      expect([path, count(main, "<h1 ")]).toEqual([path, 1])
      expect([path, /<h1 id="[a-z-]+" class="page-title">/.test(main)]).toEqual([path, true])
      if (path.startsWith("/app/admin"))
        expect([path, main.includes(`class="card p-5"`) || main.includes(">Refresh<")]).toEqual([path, false])
    }
  })
})
