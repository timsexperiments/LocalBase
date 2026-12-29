// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { CODE_LOCAL_PATH, CODE_PRIVATE_ADDRESS } from "../../src/acquire/client.ts"
import { CODE_CANCELLED } from "../../src/acquire/limits.ts"
import { dir as backendsDir } from "../../src/backends/definition.ts"
import { resolveImport } from "../../src/library/imports.ts"
import type { Library } from "../../src/library/library.ts"
import { LOCAL_PATH_IMPORTS_KEY, PRIVATE_IMPORTS_KEY } from "../../src/store/settings.ts"
import {
  addEachKind,
  addWithTemplate,
  addImport,
  newTestLibrary,
  run,
  serve,
  setEnv,
  slowSource,
  startImport,
  tempDir
} from "../library/helpers.ts"
import { host, INSTALLABLE, INSTALLED, MISSING } from "../../src/backends/host.ts"
import { marshalModel, model } from "../../src/models/model.ts"
import { failureOf } from "../effects.ts"
import {
  type App,
  CHAT_MODEL,
  OTHER_CHAT_MODEL,
  expectText,
  installModels,
  libraryComputer,
  openApp
} from "./harness.ts"

const MODEL = "qwen3.6-35b-a3b-iq4_nl_xl"
const MANAGER = ["models:manage", "models:read"]
const BACKEND = `/app/models/backend/${MODEL}`

const open = async (as: ReadonlyArray<string> = MANAGER) => {
  const library = await newTestLibrary()
  const { catalog, store, root } = library
  return { library, app: openApp({ as, library, catalog, store, rootDir: root.dir }) }
}

const audited = (app: App, event: string) => app.logged.events(event).map((record) => record.ann)
const allow = (library: Library, key: string) => run(library.store.setSetting(key, "on"))

describe("a model's backend", () => {
  test("is chosen and reset by a manager, and each change audited", async () => {
    const { app } = await open()
    expect((await app.post(BACKEND, { backend: "llama.cpp-cpu" })).status).toBe(200)
    expect((await app.post(BACKEND, { reset: "1" })).status).toBe(200)
    await app.post(BACKEND, { backend: "planted-value" })
    app.allow(["models:read"])
    await app.post(BACKEND, { backend: "llama.cpp-cpu" })
    const change = { actor_kind: "browser-session", actor_id: "u", target_kind: "model", target_id: MODEL }
    expect(audited(app, "audit.model-backend-changed")).toMatchObject([
      { ...change, action: "set", backend_id: "llama.cpp-cpu" },
      { ...change, action: "reset", backend_id: "" }
    ])
    expect(audited(app, "audit.model-backend-changed")).toHaveLength(2)
    expect(JSON.stringify(app.logged.records)).not.toContain("planted-value")
  })

  test("is listed first when installed, and apart when only other computers can run it", async () => {
    const { library, app } = await open()
    const install = { "llama.cpp-cpu": MISSING, "llama.cpp-metal": INSTALLED, "whisper.cpp-metal": INSTALLABLE }
    library.host = () => host({ os: "darwin", arch: "arm64", accelerators: ["metal", "cpu"], install })
    const [here, others] = (await app.get("/app/backends")).main.split("<details")
    const at = Object.keys(install).map((id) => here!.indexOf(`>${id} ·`))
    expect(at.every((i) => i > 0)).toBe(true)
    expect(at[1]!).toBeLessThan(at[2]!)
    expect(at[2]!).toBeLessThan(at[0]!)
    expectText(others!, ["for other computers", ">llama.cpp-vulkan ·"], ["not installed", ">llama.cpp-metal ·"])
  })

  test("that runs a command is registered from this computer only", async () => {
    const { library, app } = await open(["models:manage", "models:read", "system:manage", "access:manage"])
    expect((await app.post("/app/backends", { definition: "{}" })).status).toBe(404)
    expect(fs.existsSync(backendsDir(library.root.dir))).toBe(false)
    expectText((await app.get("/app/backends")).main, ["local-base backends add --file"], ["hx-post", "<form"])
  })
})

describe("an import", () => {
  test("from a private address or a local path waits for the owner to allow it", async () => {
    // A configured mirror allows its own host, even on loopback.
    setEnv("HF_ENDPOINT", "")
    const { library } = await open()
    let reached = 0
    const source = `${serve(() => {
      reached++
      return new Response("")
    })}/m.gguf`
    const resolve = async (source: string) => {
      const request = { source, task: "chat", id: "x", allowHttp: true, confirmed: true }
      const refused = await failureOf(resolveImport(library, request, ""))
      expectText(refused?.message ?? "", [], ["configure", "allow-"])
      return refused?.code
    }
    const path = join(tempDir(), "file.gguf")
    expect([await resolve(source), await resolve(path), reached]).toEqual([CODE_PRIVATE_ADDRESS, CODE_LOCAL_PATH, 0])
    await allow(library, PRIVATE_IMPORTS_KEY)
    await resolve(source)
    expect([await resolve(path), reached]).toEqual([CODE_LOCAL_PATH, 1])
    await allow(library, LOCAL_PATH_IMPORTS_KEY)
    expect(await resolve(path)).toBe("import_unresolved")
  })

  test("is planned, confirmed and started, with a backend if one was chosen, and audited", async () => {
    const { library, app } = await open()
    await allow(library, PRIVATE_IMPORTS_KEY)
    expectText((await app.get("/app/models/import")).body, ["only add models from publishers you trust"])
    const source = `${slowSource()}/m.gguf`
    for (const [id, backend] of [
      ["chose", "llama.cpp-cpu"],
      ["auto", "auto"]
    ] as const) {
      const plan = await app.post("/app/models/import/resolve", { source, allow_http: "1", id, task: "chat" })
      expectText(plan.body, ["Size checked when you confirm"])
      const token = /name="token" value="([^"]+)"/.exec(plan.body)?.[1] ?? ""
      const started = await app.post("/app/models/import/start", { token, backend, confirm: "1" })
      expectText(started.body, [`id="import-job"`])
    }
    const start = { action: "start", actor_id: "u", target_kind: "import-job" }
    expect(audited(app, "audit.imports-changed")).toMatchObject([start, start])
    expect(audited(app, "audit.model-backend-changed")).toMatchObject([
      { action: "import", target_id: "chose", backend_id: "llama.cpp-cpu" }
    ])
  })

  test("asks what a model does only when its source doesn't say", async () => {
    const { library, app } = await open()
    await allow(library, PRIVATE_IMPORTS_KEY)
    const asked = { source: `${slowSource()}/m.gguf`, allow_http: "1", id: "unsaid" }
    const choice = 'name="task" required'
    expectText((await app.post("/app/models/import/resolve", { ...asked, task: "chat" })).body, [], [choice])
    const plan = (await app.post("/app/models/import/resolve", asked)).body
    expectText(plan, [choice])
    const token = /name="token" value="([^"]+)"/.exec(plan)?.[1] ?? ""
    const start = { token, backend: "auto", confirm: "1", task: "embeddings" }
    expectText((await app.post("/app/models/import/start", start)).body, [`id="import-job"`])
  })

  test("is cancelled by a manager, and says so without calling it a failure", async () => {
    const { library, app } = await open()
    const { job, ended } = await startImport(library, slowSource(), "stopme")
    const page = `/app/models/import/jobs/${job}`
    const cancel = "/app/models/import/cancel"
    expectText((await app.get(page)).body, [`name="job" value="${job}"`, `hx-post="${cancel}"`])
    expect((await app.post(cancel, { job: "imp_none" })).status).toBe(404)
    expect(audited(app, "audit.imports-refused")).toMatchObject([
      { action: "cancel", status: 404, reason: "import_not_found" }
    ])
    expect(library.job(job)?.state).toBe("running")
    expect((await app.post(cancel, { job })).status).toBe(200)
    expect(await ended()).toMatchObject({ state: "cancelled", errorCode: CODE_CANCELLED })
    expectText((await app.get(page)).body, ["was cancelled"], ["Cancel import", "The import failed", `role="alert"`])
  })

  test("is listed with where it came from, never its whole link, and counts as something to chat with", async () => {
    const { library, app } = await open()
    await addImport(library, "talker", "chat", { kind: "url", url: "https://secret.example/m.gguf" }, false)
    expect((await app.get("/app")).headers.get("Location")).toBe("/app/welcome")
    await addImport(library, "hub", "chat", { kind: "huggingface", repo: "org/repo", revision: "abc" }, true)
    expect((await app.get("/app")).headers.get("Location")).toBe("/app/chat")
    const { main } = await app.get("/app/models")
    expect(main).toMatch(/My hub[\s\S]*?imported from Hugging Face org\/repo<[\s\S]*?>Ready</)
    expect(main).toMatch(/My talker[\s\S]*?imported from a link<[\s\S]*?Files missing</)
    expectText(main, ["1 installed · "], ["secret.example"])
  })

  test("is offered once in chat and to apps, after the default and before what isn't here", async () => {
    const library = await newTestLibrary()
    installModels(library.root.dir, library.catalog, [CHAT_MODEL])
    await addImport(library, "ready", "chat", {}, true)
    await addImport(library, "missing", "chat", {}, false)
    await addImport(library, "embedder", "embeddings", {}, true)
    const same = model({ id: CHAT_MODEL, tasks: ["chat"], variants: [], origin: "import" })
    await run(library.store.saveImportedModel(CHAT_MODEL, marshalModel(same)))
    const app = openApp(await libraryComputer(library, [CHAT_MODEL, OTHER_CHAT_MODEL]))
    const chat = /id="chat-models">(.*?)<\/script>/.exec((await app.get("/app/chat")).body)?.[1] ?? "[]"
    const offered = JSON.parse(chat) as Array<{ id: string; ready: boolean; default: boolean }>
    expect(offered.map((m) => [m.id, m.ready, m.default])).toEqual([
      [CHAT_MODEL, true, true],
      ["ready", true, false],
      [OTHER_CHAT_MODEL, false, false],
      ["missing", false, false]
    ])
    const connect = (await app.get("/app/connect")).main
    expect([...connect.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1])).toEqual([CHAT_MODEL, "ready"])
  })

  test("has what its file says it can do, and no guess where it says nothing", async () => {
    const library = await newTestLibrary()
    await addEachKind(library)
    await addWithTemplate(library, "thinker", "{% if enable_thinking %}<think>{% endif %}")
    const app = openApp(await libraryComputer(library, []))
    const chat = /id="chat-models">(.*?)<\/script>/.exec((await app.get("/app/chat")).body)?.[1] ?? "[]"
    const offered = JSON.parse(chat) as Array<{ id: string; tools?: boolean; thinks?: boolean; context?: number }>
    const tools = Object.fromEntries(offered.map((m) => [m.id, m.tools]))
    expect(tools).toMatchObject({ able: true, plain: false })
    expect(tools["unsaid"]).toBeUndefined()
    expect(offered.filter((m) => m.thinks).map((m) => m.id)).toEqual(["thinker"])
    // What a reply gets here, not the 100,000 that its file allows.
    expect(offered.find((m) => m.id === "able")?.context).toBe(8192)
    const page = async (id: string) => (await app.get(`/app/models/m/${id}`)).main
    const [uses, cannot, unknown] = ["Uses tools", "Can’t use tools", "Not known yet if it uses tools"] as const
    const tested = "Tested on this computer"
    expectText(await page("able"), [uses], [cannot, unknown, tested, "Tool calling"])
    expectText(await page("plain"), [cannot], [uses, unknown, tested])
    expectText(await page("unsaid"), [unknown], [cannot, tested])
    const { model: able } = (await run(library.importedById("able")))!
    const { sha256 } = able.variants[0]!.artifacts.find((a) => a.role === "weights")!
    const subject = { modelId: "able", artifactSha256: sha256, engine: "e", template: "t" }
    for (const known of [undefined, undefined, false]) {
      await run(library.store.beginToolTry(subject))
      await run(library.store.recordToolMiss(subject))
      expectText(await page("able"), known === false ? [cannot, tested] : [uses], known === false ? [uses] : [tested])
    }
    await run(library.store.recordToolsWork(subject))
    expectText(await page("able"), [uses, tested], [cannot])
  })
})
