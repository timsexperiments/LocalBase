// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { qualified } from "../../src/catalog/spec.ts"
import { Req } from "../../src/web/http.ts"
import { matchesTask, presentTasks, task, taskFilter } from "../../src/web/models.ts"
import { REPO } from "../fixture.ts"
import { catalog } from "../runtime/llmtest.ts"
import { addImport, newTestLibrary } from "../library/helpers.ts"
import { answer, connectUI, get, plainUI, signedIn } from "./harness.ts"

const mainOf = (body: string) => /<main id="main"[\s\S]*?<\/main>/.exec(body)?.[0] ?? ""
const shellUI = () => connectUI(undefined, () => answer(200, "{}"), "127.0.0.1:2273")

/** installSparse puts a qualified chat model's files in root at their expected sizes, and returns its id. */
const installSparse = async (root: string): Promise<string> => {
  for (const s of (await catalog()).all()) {
    const [t, chat] = task(s)
    if (!chat || t !== "Chat" || !qualified(s) || s.experimentalRuntime) continue
    const dir = join(root, "models", s.kind)
    fs.mkdirSync(dir, { recursive: true })
    for (const a of s.artifacts) {
      fs.writeFileSync(join(dir, a.filename), "")
      fs.truncateSync(join(dir, a.filename), a.expectedSizeBytes)
    }
    return s.modelId
  }
  throw new Error("no qualified chat model in the catalog")
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

describe("models", () => {
  test("lists installed models first", async () => {
    const u = await shellUI()
    const id = await installSparse(u.dir)
    const main = mainOf((await get(u, "/app/models")).body)
    expect(main).toContain(`<h1 id="models-title" class="page-title">Models</h1>`)
    expect(main.split("<h1").length - 1).toBe(1)
    for (const gone of ["eyebrow", "Your library", "Memory available now"]) expect(main).not.toContain(gone)
    expect(main.split(`href="/app/models/get"`).length - 1).toBe(2)
    expect(main).toContain(`aria-label="Get a model"`)
    expect(main).toMatch(
      new RegExp(`<a href="/app/models/m/${escapeRe(id)}" class="model-row">[\\s\\S]*?<span class="pill">Off</span>`)
    )
    expect(main).toContain("1 installed · ")
  })

  test("lists imports with where they came from, and counts one as something to chat with", async () => {
    const library = await newTestLibrary()
    const u = plainUI({ ...signedIn(undefined), catalog: library.catalog, library, rootDir: library.root.dir })
    await addImport(library, "talker", "chat", { kind: "url", url: "https://secret.example/m.gguf" }, false)
    expect((await get(u, "/app")).headers.get("location")).toBe("/app/welcome")
    await addImport(library, "hub", "chat", { kind: "huggingface", repo: "org/repo", revision: "abc" }, true)
    expect((await get(u, "/app")).headers.get("location")).toBe("/app/chat")
    const main = mainOf((await get(u, "/app/models")).body)
    expect(main).toMatch(/My hub[\s\S]*?imported from Hugging Face org\/repo<[\s\S]*?<span class="pill">Ready</)
    expect(main).toMatch(/My talker[\s\S]*?imported from a link<[\s\S]*?Files missing</)
    expect(main).toContain("1 installed · ")
    expect(main).not.toContain("secret.example")
  })

  test("points to Get models when none are installed", async () => {
    const main = mainOf((await get(await shellUI(), "/app/models")).body)
    expect(main).toContain("What would you like to do first?")
    expect(main).toContain(`href="/app/welcome/choose"`)
    expect(main).not.toContain(`id="lib-search"`)
    expect(main).not.toContain(`aria-label="Filter by task"`)
  })

  test("filters models by task", () => {
    for (const [raw, want] of Object.entries({
      "": "all",
      chat: "chat",
      images: "images",
      other: "other",
      bogus: "all",
      Chat: "all"
    })) {
      const r = new Req({
        method: "GET",
        url: "/app/models?filter=" + encodeURIComponent(raw),
        host: "x",
        headers: new Headers()
      })
      expect([raw, taskFilter(r)]).toEqual([raw, want])
    }
    expect(matchesTask("other", "Images")).toBe(true)
    expect(matchesTask("other", "Chat")).toBe(false)
    expect(matchesTask("images", "Images")).toBe(true)
    expect(matchesTask("chat", "Speech")).toBe(false)
    expect(presentTasks(["Video", "Chat", "Chat"])).toEqual(["Chat", "Video"])
  })

  test("never ranks models in its copy", () => {
    const web = join(REPO, "assets/web")
    const files = fs
      .readdirSync(join(web, "templates"))
      .filter((f) => f.endsWith(".html"))
      .map((f) => join(web, "templates", f))
    files.push(join(web, "static/js/decisions.js"), join(web, "static/js/decision-read.js"))
    const ranking = /\b(best|fastest|faster|top-rated|smartest|most popular)\b/i
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8").replace(/\{\{\/\*[\s\S]*?\*\/\}\}/g, "")
      expect([f, ranking.exec(text)?.[0]]).toEqual([f, undefined])
    }
  })

  test("shows the catalog by task", async () => {
    const u = await shellUI()
    const id = await installSparse(u.dir)
    let main = mainOf((await get(u, "/app/models/get")).body)
    expect(main).toContain("From the LocalBase catalog")
    expect(main).toContain(`aria-label="Filter by task"`)
    expect(main).toMatch(new RegExp(`id="cat-${escapeRe(id)}"[\\s\\S]*?<span class="pill pill-ok">Installed</span>`))
    expect(main).toContain(`hx-post="/app/models/get/recipe"`)
    expect(main).not.toContain("tokens/s")
    expect(main).not.toContain("downloads")
    // Only images.
    main = mainOf((await get(u, "/app/models/get?filter=images")).body)
    expect(main).not.toContain("· Chat ·")
    expect(main).not.toContain(">Chat · ")
    expect(main).toContain("Images · ")
  })
})
