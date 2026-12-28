// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Removing a model that is loaded, starting, shared, the default, or on a root something else is changing. */
import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { acquireOperation } from "../../../src/lease/lease.ts"
import { writeUserEntry } from "../../../src/catalog/user.ts"
import { planRemoval } from "../../../src/library/remove.ts"
import type { Service } from "../../../src/runtime/service.ts"
import { tinyChat } from "../../cmd/models.ts"
import { addImport, newTestLibrary } from "../../library/helpers.ts"
import { installSparse, run, waitFor, withEnv } from "../../runtime/llmtest.ts"
import { newTestService } from "../../runtime/servicetest.ts"
import { CHAT_MODEL, EMBEDDING_MODEL, type Gateway, newGateway, type Options } from "../gatewaytest.ts"
import { ask, type Body, HOST, post } from "./admin.ts"

const MANAGEMENT = "/_localbase/model-management"
const DEFAULTS = "/_localbase/default-chat-models"
const OTHER = "qwen3.5-4b-q4_k_m"
const Q4 = "flux2-klein-4b-q4_0"
const Q8 = "flux2-klein-4b-q8_0"

const act = (action: string, modelId: string) => ({ action, modelId })
const manage = (g: Gateway, ...steps: ReadonlyArray<readonly [Body, string, ...ReadonlyArray<string>]>) =>
  post(g, MANAGEMENT, ...steps.map(([body, ...want]) => [HOST, body, ...want] as const))
const saved = (g: Gateway) => run(g.store.loadConfig())
const files = (g: Gateway, id: string) => {
  const { artifacts, kind } = g.cat.byId(id)!
  return artifacts.map((a) => join(g.root.modelsDir(kind), a.filename))
}
const here = (g: Gateway, id: string) => files(g, id).map((path) => fs.existsSync(path))
const install = (g: Gateway, ...ids: ReadonlyArray<string>) => {
  for (const id of ids) {
    const spec = g.cat.byId(id)!
    fs.mkdirSync(g.root.modelsDir(spec.kind), { recursive: true, mode: 0o700 })
    installSparse(g.root.modelsDir(spec.kind), spec)
  }
}

/** A gateway whose image runtime is loading what `held` names, and an import "mine" with its file here. */
const holding = async (options: Options = {}) => {
  const held: Array<string> = []
  const image = {
    running: () => "",
    loadedOrLoading: () => held,
    activity: () => ({ inFlight: 0, queued: 0 }),
    close: () => Effect.void
  } as unknown as Service
  const library = await newTestLibrary()
  await addImport(library, "mine", "image", {}, true)
  const g = await newGateway({ image, library, ...options })
  install(g, Q4)
  const imported = join(library.root.dir, "models", "imported", "mine", "w.gguf")
  const kept = (id: string) => (id === "mine" ? fs.existsSync(imported) : here(g, id).every(Boolean))
  return { g, held, kept, library, imported }
}

describe("a model a runtime holds", () => {
  test("is not removed while its backend starts or works", async () => {
    await withEnv({ GGML_FAKE_STARTUP_MS: "1500" }, async () => {
      const { s } = await newTestService()
      const library = await newTestLibrary()
      await addImport(library, "a", "transcription", {}, true)
      const g = await newGateway({ stt: s, library })
      const path = join(library.root.dir, "models", "imported", "a", "w.gguf")
      const starting = run(s.acquire("a"))
      await waitFor("the start", () => s.loadedOrLoading().includes("a"))
      expect(s.running()).toBe("")
      await manage(g, [act("remove", "a"), "409 model_busy", "This model is starting."])
      const lease = await starting
      await manage(g, [act("remove", "a"), "409 model_busy", "Wait for it to finish"])
      expect(fs.existsSync(path)).toBe(true)
      lease.release()
      await manage(g, [act("remove", "a"), "200", `"freedBytes":4`])
      expect([s.running(), fs.existsSync(path)]).toEqual(["", false])
    })
  }, 30_000)

  test.each([Q4, "mine"])("is not removed when %s was loaded while the removal waited its turn", async (id) => {
    const { g, held, kept } = await holding()
    const other = await run(acquireOperation(g.root.dir, "test"))
    const removal = manage(g, [act("remove", id), "409 model_busy"])
    await Bun.sleep(150)
    held.push(id)
    await run(other.release)
    await removal
    expect(kept(id)).toBe(true)
  })

  test.each([Q4, "mine"])("is not removed when %s was loaded as it was deselected", async (id) => {
    let load = () => {}
    const { g, held, kept } = await holding({ overrides: () => Effect.sync(() => load()) })
    load = () => void held.push(id)
    await manage(g, [act("remove", id), "409 model_busy"])
    expect(kept(id)).toBe(true)
  })

  test("is not uninstalled, though nothing chose it", async () => {
    const { g, held, kept } = await holding()
    held.push(Q4)
    await manage(g, [act("uninstall", Q4), "409 conflict", "Disable the model"])
    expect(kept(Q4)).toBe(true)
  })
})

/** Two entries a person added for one file. */
const twins = async (options: Options = {}) => {
  const g = await newGateway(options)
  for (const id of ["one", "twin"]) await tinyChat(g.root.dir, id, "GGUF", "shared.gguf")
  await manage(g, [{ action: "refresh" }, "200"], [act("activate", "one"), "200"])
  return { g, path: join(g.root.modelsDir("llm"), "shared.gguf") }
}

describe("a file two models name", () => {
  test("goes with the one that is removed when the other is off, which stays off", async () => {
    const { g, path } = await twins()
    const context = { rootDir: g.root.dir, catalog: g.cat, config: await saved(g), held: new Set<string>() }
    expect(Result.getOrThrow(planRemoval(context, g.cat.byId("one")!))).toMatchObject({ bytes: 4, alsoGone: ["twin"] })
    await manage(g, [act("remove", "one"), "200", `"freedBytes":4`])
    expect(fs.existsSync(path)).toBe(false)
    expect((await saved(g)).selected["llm"]).not.toContain("twin")
  })

  test("stays for the other when that is on, or loaded", async () => {
    const on = await twins()
    await manage(on.g, [act("enable", "twin"), "200"], [act("remove", "one"), "200", `"freedBytes":0`])
    expect(fs.existsSync(on.path)).toBe(true)
    expect((await saved(on.g)).active["llm"]).toBe("twin")

    const image = { running: () => "twin", loadedOrLoading: () => ["twin"], close: () => Effect.void }
    const loaded = await twins({ image: image as unknown as Service })
    await manage(loaded.g, [act("remove", "one"), "200", `"freedBytes":0`])
    expect(fs.existsSync(loaded.path)).toBe(true)
  })

  test("goes when the other is on but can't run without its own file", async () => {
    const g = await newGateway()
    install(g, Q4, Q8)
    await manage(g, [act("enable", Q4), "200"], [act("enable", Q8), "200"])
    const own = files(g, Q8).filter((path) => !files(g, Q4).includes(path))
    expect(own).toHaveLength(1)
    fs.rmSync(own[0]!)
    await manage(g, [act("remove", Q4), "200"])
    expect(fs.readdirSync(g.root.modelsDir("image"))).toEqual([])
  })
})

describe("a style, which lists its base model's files as its own", () => {
  const withStyle = async (id: string) => {
    const g = await newGateway({ whole: true })
    install(g, id)
    const base = await Bun.file(join(import.meta.dir, `../../../assets/catalog/image/${id}.json`)).json()
    const lora = { sourcePath: "s", filename: "style.safetensors", expectedSizeBytes: 9, sha256: "a".repeat(64) }
    const entry = { ...base, modelId: "style", artifacts: [...base.artifacts, { ...lora, role: "supplementary" }] }
    await run(writeUserEntry(g.root.dir, entry))
    await manage(g, [{ action: "refresh" }, "200"], [act("enable", id), "200"], [act("disable", id), "200"])
    const library = async () => (await g.send("GET", "/app/models", { headers: await g.localSession() })).body
    return { g, library, partial: join(g.root.modelsDir("image"), "style.safetensors.partial") }
  }

  test("has no unfinished download when only the base model is here", async () => {
    const { g, library } = await withStyle(Q4)
    expect(await library()).not.toContain("Download not finished")
    await manage(g, [act("remove", "style"), "200", `"freedBytes":0`])
    expect(here(g, Q4)).toEqual([true, true, true])
  })

  test("is discarded without the base model, though that is off", async () => {
    const { g, library, partial } = await withStyle(Q4)
    fs.writeFileSync(partial, "half")
    expect(await library()).toContain("Download not finished")
    await manage(g, [act("remove", "style"), "200", `"freedBytes":4`])
    expect([fs.existsSync(partial), ...here(g, Q4)]).toEqual([false, true, true, true])
  })
})

describe("the default", () => {
  test.each([
    ["the default", ["first", "gone"]],
    ["listed first, with another active", ["listed", "gone"]]
  ])("goes to an installed model that is on, before a listed one without its files: %s", async (_, list) => {
    const g = await newGateway()
    const [leaving] = list as [string]
    for (const id of ["first", "gone", "third", "listed"]) await tinyChat(g.root.dir, id)
    await manage(g, [{ action: "refresh" }, "200"], [act("activate", "first"), "200"])
    for (const id of ["gone", "third", leaving]) await manage(g, [act("enable", id), "200"])
    await post(g, DEFAULTS, [HOST, { models: list }, "200"])
    fs.rmSync(files(g, "gone")[0]!)
    await manage(g, [act("remove", leaving), "200"])
    const now = await saved(g)
    expect([now.active["llm"], now.defaultLlms]).toEqual([leaving === "first" ? "third" : "first", undefined])
  })

  test("never goes to a model that can't chat or is off, and the next one turned on takes it", async () => {
    const g = await newGateway()
    install(g, CHAT_MODEL, EMBEDDING_MODEL, OTHER)
    await manage(g, [act("enable", EMBEDDING_MODEL), "200"], [act("remove", CHAT_MODEL), "200"])
    expect((await saved(g)).active["llm"]).toBe(CHAT_MODEL)
    expect((await saved(g)).selected["llm"]).not.toContain(OTHER)
    await manage(g, [act("enable", OTHER), "200"])
    expect((await saved(g)).active["llm"]).toBe(OTHER)
  })
})

test("nothing changes while something else changes the models", async () => {
  const { g, held, kept } = await holding()
  await manage(g, [act("activate", Q4), "200"])
  let unloaded = false
  const image = g.server["models"].management.opts.runtimes.image!
  Object.assign(image, { running: () => Q4, unload: () => Effect.sync(() => ((unloaded = true), 0)) })
  held.push(Q4)
  const other = await run(acquireOperation(g.root.dir, "test"))
  await manage(g, [act("remove", Q4), "409 conflict", "Something else is changing the models", "files are still here"])
  await run(other.release)
  expect([unloaded, kept(Q4), (await saved(g)).active["image"]]).toEqual([false, true, Q4])
}, 30_000)

test("an import whose files can't be deleted stays listed, and can be removed again", async () => {
  const { g, library, imported } = await holding()
  const folder = join(imported, "..")
  fs.chmodSync(folder, 0o500)
  try {
    await manage(
      g,
      [act("remove", "mine"), "503 service_unavailable"],
      [act("remove", "mine"), "503 service_unavailable"]
    )
    expect((await run(library.imported())).map((e) => e.model.id)).toEqual(["mine"])
  } finally {
    fs.chmodSync(folder, 0o700)
  }
  await manage(g, [act("remove", "mine"), "200", `"freedBytes":4`], [act("remove", "mine"), "404 model_not_found"])
  expect(fs.existsSync(folder)).toBe(false)
})

test("an import is not removed while a model installs", async () => {
  const { g, kept } = await holding()
  Object.assign(g.server["models"].management.opts, { installModel: () => Effect.never })
  await manage(
    g,
    [act("install", OTHER), "202"],
    [act("remove", "mine"), "409 conflict", "Wait for the current installation"]
  )
  expect(kept("mine")).toBe(true)
  await ask(g, HOST, "POST", MANAGEMENT, act("cancel", OTHER))
})
