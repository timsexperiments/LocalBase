// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * chat_import_test.go, studio_boxes_test.go, form_restore_test.go, controls_test.go,
 * results_title_test.go, picture_edit_test.go, preview_site_test.go and read_failure_test.go:
 * what the pages promise beyond one handler.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { importedDir } from "../../src/acquire/acquire.ts"
import { hasCapability, primary, qualified } from "../../src/catalog/spec.ts"
import { chatCandidates } from "../../src/library/chatCandidates.ts"
import { artifact, marshalModel, model, variant } from "../../src/models/model.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { importedChatModels } from "../../src/web/chat.ts"
import { STUDIO_NAMES } from "../../src/web/core.ts"
import { catalogRows } from "../../src/web/models.ts"
import { makeUI } from "../../src/web/ui.ts"
import { REPO } from "../fixture.ts"
import { newTestLibrary, run } from "../library/helpers.ts"
import { FakeAPI, answer, connectUI, get, mainOf, send, wrap } from "./harness.ts"

const WEB = join(REPO, "internal/web")
const template = (name: string) => fs.readFileSync(join(WEB, "templates", name), "utf8")
const templates = () =>
  fs
    .readdirSync(join(WEB, "templates"))
    .filter((f) => f.endsWith(".html"))
    .sort()
const scripts = () =>
  fs
    .readdirSync(join(WEB, "static/js"))
    .filter((f) => f.endsWith(".js"))
    .sort()
const all = (re: RegExp, s: string) => [...s.matchAll(re)]

describe("chat import", () => {
  test("TestChatOffersImportedModels", async () => {
    const l = await newTestLibrary()
    const variants = [
      variant({ id: "q4", artifacts: [artifact({ filename: "w.gguf", role: "weights", required: true })] })
    ]
    const save = (m: ReturnType<typeof model>) => run(l.store.saveImportedModel(m.id, marshalModel(m)))
    await save(
      model({
        id: "my-vision-chat",
        name: "My Vision Chat",
        tasks: ["chat"],
        capabilities: ["vision"],
        variants,
        origin: "import"
      })
    )
    await save(model({ id: "my-missing-chat", tasks: ["chat"], variants, origin: "import" }))
    await save(model({ id: "my-embedder", tasks: ["embeddings"], variants, origin: "import" }))
    const d = importedDir(l.root.dir, "my-vision-chat")
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(join(d, "w.gguf"), "GGUF")
    const cands = await run(chatCandidates(emptyConfig(), l.catalog, l.root.modelsDir("llm"), l))
    const got = new Map(importedChatModels(cands).map((m) => [m.id, m]))
    const vision = got.get("my-vision-chat")
    expect([vision?.ready, vision?.vision, vision?.name, vision?.inputs.join(",")]).toEqual([
      true,
      true,
      "My Vision Chat",
      "text,image"
    ])
    const missing = got.get("my-missing-chat")
    expect([missing?.ready, missing?.name]).toEqual([false, "my-missing-chat"])
    expect(got.has("my-embedder")).toBe(false)
  })
})

describe("templates", () => {
  test("TestStudioBoxesStayOutOfFormRestore", () => {
    const box = /<(?:textarea|input)\b[^>]*>/g
    const notTyped = /type="(?:hidden|radio|checkbox|file|range)"/
    let seen = 0
    for (const name of ["lab.html", "studio.html", "voices.html"])
      for (const [tag] of all(box, template(name))) {
        if (notTyped.test(tag)) continue
        seen++
        expect([name, tag.includes(`autocomplete="off"`)]).toEqual([name, true])
      }
    expect(seen).toBeGreaterThanOrEqual(7)
    // Decisions builds its option boxes in script, and they hold typed words too.
    const js = fs.readFileSync(join(WEB, "static/js/decisions.js"), "utf8")
    const built = all(/el\("input", \{ class: "input"[^\n]*/g, js).map((m) => m[0])
    expect(built.length).toBeGreaterThanOrEqual(2)
    for (const line of built) expect(line).toContain(`autocomplete: "off"`)
  })

  test("TestTypedBoxesStayOutOfFormRestore", () => {
    const tag = /<(input|textarea)\b[^>]*>/g
    const notTyped = /type="?(hidden|checkbox|radio|file|submit|button|range|color)"?/
    const name = /(?:id|name)="([^"]*)"/
    // Credentials, where a password manager needs the right token. Browsers don't restore passwords.
    const credentials: Record<string, string> = {
      "client-secret": "new-password",
      "smtp-user": "username",
      "smtp-pass": "new-password"
    }
    let boxes = 0
    for (const f of templates()) {
      if (f === "lab.html") continue
      for (const [box] of all(tag, template(f))) {
        if (notTyped.test(box)) continue
        boxes++
        const id = name.exec(box)?.[1] ?? ""
        const want = credentials[id]
        if (want !== undefined) {
          expect([f, box.includes(`autocomplete="${want}"`)]).toEqual([f, true])
          continue
        }
        expect([f, box, box.includes(`autocomplete="off"`)]).toEqual([f, box, true])
      }
    }
    expect(boxes).toBeGreaterThanOrEqual(30)
  })

  test("TestControlsAtLeast16px", () => {
    const control = /<(input|textarea|select)\b[^>]*>/g
    const klass = /class="([^"]*)"/
    const small = /\btext-(xs|sm|\[(1[0-5]|[0-9])px\])\b/
    let checked = 0
    for (const f of templates())
      for (const [tag] of all(control, template(f))) {
        if (
          tag.includes(`type="hidden"`) ||
          /\shidden[\s>]/.test(tag) ||
          tag.includes(`type="checkbox"`) ||
          tag.includes(`type="radio"`)
        )
          continue
        checked++
        const m = klass.exec(tag)
        const cls = m === null ? "" : ` ${m[1]} `
        expect([f, tag, small.test(cls)]).toEqual([f, tag, false])
        expect([f, tag, cls.includes(" input ") || cls.includes(" text-base ")]).toEqual([f, tag, true])
      }
    expect(checked).toBeGreaterThanOrEqual(20)
  })

  test("TestInteractiveTextAtLeast16px", () => {
    const small = /\btext-(xs|sm|\[(1[0-5]|[0-9])px\]|\[0\.\d+rem\])\b/
    const tags = /<(a|button|summary|label)\b[^>]*class="([^"]*)"/g
    let checked = 0
    for (const f of templates())
      for (const m of all(tags, template(f))) {
        checked++
        expect([f, m[2], small.test(m[2] ?? "")]).toEqual([f, m[2], false])
      }
    const built = /"(?:btn|chip)\b[^"]*"|\ba\.className = "[^"]*"|facts\.className = "[^"]*"/g
    for (const f of scripts())
      for (const [s] of all(built, fs.readFileSync(join(WEB, "static/js", f), "utf8"))) {
        checked++
        expect([f, s, small.test(s)]).toEqual([f, s, false])
      }
    const css = fs.readFileSync(join(WEB, "css/input.css"), "utf8")
    for (const c of [".btn", ".chip"]) {
      const rule = new RegExp(c.replace(".", "\\.") + ` \\{\\s*@apply ([^;]*);`).exec(css)
      expect([c, rule !== null && ` ${rule[1]} `.includes(" text-base ")]).toEqual([c, true])
    }
    expect(checked).toBeGreaterThanOrEqual(50)
  })

  test("TestResultsAreNamedApartFromTheirPage", () => {
    const headings = all(
      /eq \.Tab "(\w+)"\}\}<h2 id="results-title" class="sr-only">([^<]+)<\/h2>/g,
      template("lab.html")
    )
    expect(headings.length).toBeGreaterThanOrEqual(3)
    for (const h of headings) {
      const tab = h[1] ?? ""
      const page = STUDIO_NAMES[tab]
      expect([tab, page !== undefined]).toEqual([tab, true])
      expect(h[2]).not.toBe(page)
    }
  })
})

describe("pages", () => {
  test("TestGetSaysWhichCanEditPictures", async () => {
    const u = await connectUI(undefined, () => answer(200, "{}"), "127.0.0.1:2273")
    const main = mainOf((await get(u, "/app/models/get?filter=images")).body)
    const rows = all(/<li class="model-row" id="cat-([^"]+)">[\s\S]*?<\/li>/g, main)
    expect(rows.length).toBeGreaterThan(0)
    let editors = 0
    for (const r of rows) {
      const says = r[0].includes("Can edit pictures")
      const s = u.ui.d.catalog?.byId(r[1] ?? "")
      const can = s !== undefined && hasCapability(s, "image-to-image")
      expect([r[1], says]).toEqual([r[1], can])
      if (says) editors++
    }
    expect(editors).toBeGreaterThan(0)
    const page = (await get(u, "/app/models/m/juggernaut-xl-v9")).body
    expect(page).toContain(`<li class="badge">Image editing</li>`)
    expect(page).not.toContain(`<li class="badge">image-to-image</li>`)
  })

  test("TestAVoicePreviewIsForThisSiteOnly", async () => {
    for (const [site, want] of [
      ["same-origin", 200],
      ["none", 200],
      ["", 200],
      ["same-site", 403],
      ["cross-site", 403],
      ["something-new", 403]
    ] as const) {
      const api = new FakeAPI()
      api.reply = answer(200, "RIFF")
      const u = makeUI({ noAuth: true, call: wrap(api.call) })
      const w = await send(
        u,
        "GET",
        "/app/lab/voices/preview?model=m&voice=v",
        site === "" ? {} : { "Sec-Fetch-Site": site }
      )
      expect([site, w.status]).toEqual([site, want])
      expect([site, api.path !== ""]).toEqual([site, want === 200])
    }
  })

  test("TestPagesReportAFailedPeakRead", async () => {
    const u = await connectUI(undefined, () => answer(200, "{}"), "127.0.0.1:2273")
    const cat = u.ui.d.catalog
    const st = u.ui.d.store
    if (cat === undefined || st === undefined) throw new Error("no catalog or store")
    const spec = cat.all().find((s) => (primary(s)?.sha256 ?? "") !== "")
    if (spec === undefined) throw new Error("no spec with a checksum")
    const models = join(u.dir, "models", spec.kind)
    fs.mkdirSync(models, { recursive: true, mode: 0o700 })
    for (const a of spec.artifacts) {
      fs.writeFileSync(join(models, a.filename), "")
      fs.truncateSync(join(models, a.filename), a.expectedSizeBytes)
    }
    expect((await get(u, "/app/models")).status).toBe(200)
    await Effect.runPromise(st.sql`DROP TABLE model_observed_memory`)
    let w = await get(u, "/app/models")
    expect(w.status).toBe(200)
    expect(w.body).toContain("Some memory figures couldn&#39;t be read")
    if (qualified(spec) && !spec.experimentalRuntime) {
      const rows = await Effect.runPromise(catalogRows(u.ui, "all"))
      expect(rows.missing).toBe(true)
    }
    w = await get(u, "/app/models/m/" + spec.modelId)
    expect(w.status).toBe(200)
    expect(w.body).toContain("so this is its estimate")
    expect(w.body).not.toContain("no such table")
  })
})
