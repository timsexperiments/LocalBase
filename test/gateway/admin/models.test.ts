// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Managing the models: installing, enabling, removing, placing and listing them. */
import type { Spec } from "../../../src/catalog/spec.ts"
import { builtInEntries } from "../../../src/catalog/builtin.ts"
import { writeUserEntry } from "../../../src/catalog/user.ts"
import { PICTURES, safetensorsHeader } from "../../models/pictures.ts"
import { describe, expect, test } from "bun:test"
import { Deferred, Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { pendingNextLoad } from "../../../src/gateway/admin/models/placement.ts"
import type { ManagementOptions } from "../../../src/library/management.ts"
import * as Install from "../../../src/install/install.ts"
import { HTTPStatusError } from "../../../src/install/reason.ts"
import { FileSystemError } from "../../../src/safefile/safefile.ts"
import { acquireOperation } from "../../../src/lease/lease.ts"
import type { Request } from "../../../src/placement/placement.ts"
import { BusyError } from "../../../src/runtime/errors.ts"
import type { LLMPlan } from "../../../src/runtime/plan.ts"
import type { Service } from "../../../src/runtime/service.ts"
import { cloneConfig, type Config, emptyConfig } from "../../../src/store/config.ts"
import { tinyChat } from "../../cmd/models.ts"
import { addEachKind, addImport, newTestLibrary } from "../../library/helpers.ts"
import { installSparse } from "../../runtime/llmtest.ts"
import { CHAT_MODEL, DECISION_MODEL, EMBEDDING_MODEL, type Gateway, newGateway, waitFor } from "../gatewaytest.ts"
import { ask, type Body, HOST, keyPrincipal, outcome, post } from "./admin.ts"

const MANAGEMENT = "/_localbase/model-management"
const DEFAULTS = "/_localbase/default-chat-models"
const DISCOVERY = "/_localbase/model-discovery"
const IMPORTS = "/_localbase/model-imports"
const MODELS = "/_localbase/models"
const OTHER = "qwen3.5-4b-q4_k_m"
const READER = keyPrincipal("reader", "models:read")

const act = (action: string, modelId = OTHER) => ({ action, modelId })
const manage = (g: Gateway, ...steps: ReadonlyArray<readonly [Body, string, ...ReadonlyArray<string>]>) =>
  post(g, MANAGEMENT, ...steps.map(([body, ...want]) => [HOST, body, ...want] as const))

const file = (g: Gateway, id: string) => join(g.root.modelsDir("llm"), g.cat.byId(id)!.artifacts[0]!.filename)
const withInstalled = async (...ids: ReadonlyArray<string>) => {
  const g = await newGateway()
  fs.mkdirSync(g.root.modelsDir("llm"), { recursive: true, mode: 0o700 })
  for (const id of ids) installSparse(g.root.modelsDir("llm"), g.cat.byId(id)!)
  return g
}
const entry = async (g: Gateway, id = OTHER) =>
  (await ask(g, HOST, "GET", MANAGEMENT)).json.models.find((m: { id: string }) => m.id === id)
const savedConfig = (g: Gateway) => Effect.runPromise(g.store.loadConfig())
const recorded = (g: Gateway) =>
  JSON.parse(fs.readFileSync(join(g.root.dir, "runtime", "model-operations.json"), "utf8")).operations

describe("management", () => {
  test("lists the catalog with what is installed", async () => {
    const g = await withInstalled(CHAT_MODEL)
    expect(await entry(g, CHAT_MODEL)).toMatchObject({
      installed: true,
      active: true,
      enabled: true,
      installUnavailableReason: "Disable this model and wait for the runtime to release it before installing."
    })
    expect(await entry(g)).toMatchObject({ installed: false, active: false, enabled: false })
    expect((await ask(g, HOST, "GET", MANAGEMENT)).json.canManage).toBe(true)
    expect((await ask(g, READER, "GET", MANAGEMENT)).json.canManage).toBe(false)
  })

  test("enables, activates, disables and removes, always keeping a default", async () => {
    const g = await withInstalled(CHAT_MODEL, OTHER)
    await manage(
      g,
      [act("enable"), "200", `"state":"complete"`],
      [act("disable", CHAT_MODEL), "409 conflict", "Activate another LLM before disabling the default."],
      [act("uninstall", CHAT_MODEL), "409 conflict", "Disable the model"],
      [act("install", CHAT_MODEL), "409 conflict", "Disable this model"],
      [act("activate"), "200"],
      [act("disable", CHAT_MODEL), "200"]
    )
    expect(g.llm.config().active["llm"]).toBe(OTHER)
    expect(g.llm.config().selected["llm"]).toEqual([OTHER])
    expect((await savedConfig(g)).active["llm"]).toBe(OTHER)
    expect(recorded(g)[CHAT_MODEL].action).toBe("disable")
    await manage(
      g,
      [act("uninstall", CHAT_MODEL), "200"],
      [act("disable"), "409 conflict", "This is the only LLM installed"]
    )
    expect([CHAT_MODEL, OTHER].map((id) => fs.existsSync(file(g, id)))).toEqual([false, true])
  })

  test("takes up what the command line changed under the root", async () => {
    const g = await withInstalled(OTHER)
    await manage(g, [act("activate"), "200"])
    await tinyChat(g.root.dir, "added")
    const chosen = await savedConfig(g)
    chosen.selected["llm"] = ["added"]
    chosen.active["llm"] = "added"
    await Effect.runPromise(g.store.saveConfig(chosen))
    expect(await entry(g, "added")).toBeUndefined()
    const refresh = (headers: Record<string, string>) =>
      g.send("POST", MANAGEMENT, { headers, body: { action: "refresh" } })
    expect((await refresh({})).status).toBe(401)
    expect(outcome(await refresh(await g.instanceToken()))).toBe("200")
    expect(await entry(g, "added")).toMatchObject({ installed: true, enabled: true, active: true })
    expect(await entry(g)).toMatchObject({ enabled: false, active: false })
    await manage(g, [{ action: "refresh", modelId: OTHER }, "400 validation_failed"])
  })

  test("removes a model in one step, whatever it was chosen for, and another becomes the default", async () => {
    const g = await withInstalled(CHAT_MODEL, OTHER)
    const { size } = fs.statSync(file(g, CHAT_MODEL))
    fs.writeFileSync(file(g, CHAT_MODEL) + ".partial", "half")
    await manage(g, [act("enable"), "200"])
    await post(g, DEFAULTS, [HOST, { models: [CHAT_MODEL, OTHER] }, "200"])
    const refused = await ask(g, READER, "POST", MANAGEMENT, act("remove", CHAT_MODEL))
    expect(outcome(refused)).toBe("403 insufficient_permissions")
    await manage(g, [act("remove", CHAT_MODEL), "200", `"action":"remove"`, `"freedBytes":${size + 4}`])
    expect(fs.readdirSync(g.root.modelsDir("llm")).filter((name) => name.includes(".partial"))).toEqual([])
    expect([CHAT_MODEL, OTHER].map((id) => fs.existsSync(file(g, id)))).toEqual([false, true])
    expect(await savedConfig(g)).toMatchObject({ active: { llm: OTHER }, selected: { llm: [OTHER] } })
    expect((await savedConfig(g)).defaultLlms).toBeUndefined()
    // The last one goes too. The computer then waits for a first model, as a new one does.
    await manage(g, [act("remove"), "200"], [act("remove", "nope"), "404 model_not_found"])
    expect(fs.existsSync(file(g, OTHER))).toBe(false)
    expect((await savedConfig(g)).active["llm"]).toBe(OTHER)
  })

  test("keeps the files a removed model shares with one still here, and only those", async () => {
    const [q4, q8] = ["flux2-klein-4b-q4_0", "flux2-klein-4b-q8_0"] as const
    const g = await newGateway()
    const dir = g.root.modelsDir("image")
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    for (const id of [q4, q8]) installSparse(dir, g.cat.byId(id)!)
    await manage(g, [act("enable", q4), "200"], [act("enable", q8), "200"], [act("remove", q4), "200"])
    const names = (id: string) => g.cat.byId(id)!.artifacts.map((a) => a.filename)
    expect(fs.readdirSync(dir).sort()).toEqual(names(q8).sort())
    await manage(g, [act("remove", q8), "200"])
    expect(fs.readdirSync(dir)).toEqual([])
  })

  test("removes an import's own folder, never the file it was copied from or a folder behind a link", async () => {
    const library = await newTestLibrary()
    const g = await newGateway({ library })
    const original = join(g.root.dir, "original.gguf")
    fs.writeFileSync(original, "GGUF")
    for (const id of ["mine", "linked"]) await addImport(library, id, "chat", { kind: "local", path: original }, true)
    const folder = (id: string) => join(library.root.dir, "models", "imported", id)
    const elsewhere = join(g.root.dir, "elsewhere")
    fs.renameSync(folder("linked"), elsewhere)
    fs.symlinkSync(elsewhere, folder("linked"))
    await manage(g, [act("remove", "mine"), "200", `"freedBytes":4`], [act("remove", "linked"), "409 unsafe_path"])
    expect([original, folder("mine"), join(elsewhere, "w.gguf")].map((p) => fs.existsSync(p))).toEqual([
      true,
      false,
      true
    ])
    expect((await Effect.runPromise(library.imported())).map((e) => e.model.id)).toEqual(["linked"])
  })

  test("leaves a model that is working alone", async () => {
    const id = "flux2-klein-4b-q4_0"
    const image = {
      running: () => id,
      loadedOrLoading: () => [id],
      activity: () => ({ inFlight: 1, queued: 0 }),
      unload: () => Effect.fail(new BusyError({ modelId: id, inFlight: 1 })),
      close: () => Effect.void
    } as unknown as Service
    const g = await newGateway({ image })
    const dir = g.root.modelsDir("image")
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    installSparse(dir, g.cat.byId(id)!)
    const files = fs.readdirSync(dir)
    await manage(g, [act("remove", id), "409 model_busy", "Wait for it to finish"])
    expect(fs.readdirSync(dir)).toEqual(files)
  })

  test("removes nothing through a link", async () => {
    const g = await withInstalled(CHAT_MODEL)
    const kept = join(g.root.dir, "kept")
    fs.writeFileSync(kept, "x")
    fs.symlinkSync(kept, file(g, OTHER))
    await manage(g, [act("uninstall"), "409 unsafe_path", "symlink"], [act("remove"), "409 unsafe_path", "symlink"])
    expect(fs.existsSync(kept)).toBe(true)
  })

  test("refuses what it can't do", async () => {
    const g = await newGateway()
    const invalid = "Invalid model management payload."
    await manage(
      g,
      [act("install", "nope"), "400 invalid_request", "Unknown catalog model."],
      [act("enable"), "409 conflict", "Install the model first."],
      [act("cancel"), "409 conflict", "No installation of this model is running."],
      ["", "400 validation_failed", invalid],
      [[], "400 validation_failed", invalid],
      [{ modelId: "x" }, "400 validation_failed", invalid],
      [act("install", ""), "400 validation_failed", invalid],
      [act("explode", "x"), "400 validation_failed", invalid],
      [{ ...act("install", "x"), extra: 1 }, "400 validation_failed", invalid],
      [act("install", "x".repeat(201)), "400 validation_failed", invalid],
      [act("install", "x".repeat(1100)), "413 validation_failed"]
    )
    const cli = { headers: await g.instanceToken() }
    const asCli = async (action: string) => outcome(await g.send("POST", MANAGEMENT, { ...cli, body: act(action) }))
    expect([await asCli("cancel"), await asCli("enable")]).toEqual(["409 conflict", "403 insufficient_permissions"])
  })

  test("keeps the running overrides, never saves them, and takes what was saved elsewhere", async () => {
    const override = (c: Config) => Effect.sync(() => void (c.llmHost = "override.example"))
    const g = await newGateway({ overrides: override })
    fs.mkdirSync(g.root.modelsDir("llm"), { recursive: true, mode: 0o700 })
    installSparse(g.root.modelsDir("llm"), g.cat.byId(OTHER)!)
    const running = cloneConfig(g.llm.config())
    await Effect.runPromise(override(running))
    g.llm.setConfig(running)
    await Effect.runPromise(g.store.saveConfig({ ...(await savedConfig(g)), hfToken: "saved-elsewhere" }))
    await manage(g, [act("enable"), "200"])
    expect(g.llm.config()).toMatchObject({ llmHost: "override.example", hfToken: "saved-elsewhere" })
    expect((await savedConfig(g)).llmHost).toBe("127.0.0.1")
  })
})

type Download = NonNullable<ManagementOptions["installModel"]>

/** A gateway whose downloads are this. */
const downloading = async (installModel: Download, configure = async (_: { root: { dir: string } }) => {}) => {
  const g = await newGateway({ configure: async (env) => (await configure(env), {}) })
  const { management } = g.server["models"]
  Object.assign(management.opts, { installModel })
  return { g, idle: () => Effect.runPromise(management.idle()), installing: () => management.installing }
}

/** Reports some progress, then writes the model's files once it is let go. */
const held = () => {
  const release = Deferred.makeUnsafe<void>()
  const download: Download = (spec, dir, o) =>
    Effect.gen(function* () {
      const { filename, expectedSizeBytes: total } = spec.artifacts[0]!
      o.report?.({
        kind: "download-progress",
        modelId: spec.modelId,
        artifactCount: 1,
        filename,
        index: 0,
        downloaded: 7,
        total,
        percent: 0,
        verification: "",
        phase: "downloading",
        note: "",
        err: undefined
      })
      yield* Deferred.await(release)
      fs.mkdirSync(dir, { recursive: true })
      installSparse(dir, spec)
    })
  return { download, release: () => Deferred.doneUnsafe(release, Effect.void) }
}

describe("an install", () => {
  test("of a model that shares its weights leaves them alone, though a runtime has them loaded", async () => {
    const VISION = "qwen3.5-4b-vision-q4_k_m"
    const hashed: Array<string> = []
    const g = await newGateway({ fake: true, noAuth: true })
    const { management } = g.server["models"]
    const dir = g.root.modelsDir("llm")
    const [weights, projector] = g.cat.byId(VISION)!.artifacts
    // The projector arrives as a finished partial, so nothing is fetched.
    const installModel: Download = (spec, to, o) =>
      Effect.suspend(() => {
        fs.writeFileSync(join(to, projector!.filename) + ".partial", "")
        fs.truncateSync(join(to, projector!.filename) + ".partial", projector!.expectedSizeBytes)
        const hash = (path: string) => (hashed.push(path), Effect.succeed(projector!.sha256))
        return Install.model(spec, to, { ...o, hash })
      })
    Object.assign(management.opts, { installModel })
    installSparse(dir, g.cat.byId(OTHER)!)
    await manage(g, [act("activate"), "200"])
    const said = await g.post("/v1/chat/completions", { model: OTHER, messages: [{ role: "user", content: "hi" }] })
    expect(said.status).toBe(200)
    expect([...management.heldModels()]).toContain(OTHER)

    // Weights that never verified could be replaced.
    const refused = `Disable ${OTHER} and wait`
    expect((await entry(g, VISION)).installUnavailableReason).toStartWith(refused)
    await manage(g, [act("install", VISION), "409 conflict", refused])

    await Effect.runPromise(Install.verifyWith(file(g, OTHER), weights!, dir, () => Effect.succeed(weights!.sha256)))
    const before = fs.statSync(file(g, OTHER))
    expect(await entry(g, VISION)).toMatchObject({
      canInstall: true,
      installed: false,
      downloadBytes: projector!.expectedSizeBytes
    })
    const total = `"totalBytes":${projector!.expectedSizeBytes}`
    await manage(g, [act("install", VISION), "202", total])
    await Effect.runPromise(management.idle())
    expect(await entry(g, VISION)).toMatchObject({
      installed: true,
      enabled: true,
      downloadBytes: 0,
      operation: { state: "complete", downloadedBytes: projector!.expectedSizeBytes }
    })
    expect(hashed.map((path) => path.includes("mmproj"))).toEqual([true])
    const after = fs.statSync(file(g, OTHER))
    expect([after.ino, after.ctimeMs]).toEqual([before.ino, before.ctimeMs])
    expect([...management.heldModels()]).toContain(OTHER)

    // A changed file is one the install would replace.
    fs.utimesSync(file(g, OTHER), 1, 1)
    fs.unlinkSync(join(dir, projector!.filename))
    await manage(g, [act("disable", VISION), "200"], [act("install", VISION), "409 conflict", refused])
  }, 30_000)

  test.each([
    ["a known family", PICTURES.sdxl, "Stable-Diffusion-XL", "Stable-Diffusion-XL"],
    ["no known family", PICTURES.refiner, "Unknown", "My pictures"]
  ])("of an added picture model reads its family from its file, with %s", async (_, picture, family, name) => {
    const added = { origin: "user", kind: "image", family: "Stable-Diffusion", modelId: "mine" }
    const download: Download = (spec, dir) =>
      Effect.sync(() => {
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(join(dir, spec.artifacts[0]!.filename), safetensorsHeader(picture))
      })
    const { g, idle } = await downloading(download)
    const entry = builtInEntries().find((e) => e["modelId"] === "dreamshaper-8-lcm")
    const size = safetensorsHeader(picture).length
    const artifacts = [
      { filename: "mine.safetensors", expectedSizeBytes: size, sha256: "a".repeat(64), role: "primary" }
    ]
    const mine = {
      ...entry,
      modelId: "mine",
      displayName: "My pictures",
      source: "https://huggingface.co/someone/mine",
      imageRuntime: undefined,
      artifacts
    }
    await Effect.runPromise(writeUserEntry(g.root.dir, JSON.parse(JSON.stringify(mine))))
    await g.send("POST", MANAGEMENT, { headers: await g.instanceToken(), body: { action: "refresh" } })
    expect(g.cat.byId("mine")).toMatchObject(added)
    await manage(g, [act("install", "mine"), "202"])
    await idle()
    expect(g.cat.byId("mine")).toMatchObject({ ...added, family })
    const listed = (await g.send("GET", "/v1/models", { token: await g.key("models:read", "inference:image") })).json
      .data
    expect(listed.find((m: { id: string }) => m.id === "mine")).toMatchObject({ name })
  })

  test("reports progress, runs alone, and becomes the default when nothing else can be", async () => {
    const { download, release } = held()
    const { g, idle } = await downloading(download)
    await manage(g, [act("install"), "202", `"state":"running"`, "Preparing installation"])
    expect(await waitFor(5000, async () => (await entry(g)).operation.downloadedBytes === 7)).toBe(true)
    await manage(g, [act("enable", CHAT_MODEL), "409 conflict", "Wait for the current installation to finish."])
    release()
    await idle()
    const { operation } = await entry(g)
    expect(operation).toMatchObject({ state: "complete", downloadedBytes: operation.totalBytes })
    expect(g.llm.config().active["llm"]).toBe(OTHER)
    expect(g.llm.config().selected["llm"]).toContain(OTHER)
  })

  test("can be cancelled, and says so when asked again", async () => {
    const { g } = await downloading(held().download)
    const cancelled = `"state":"cancelled"`
    await manage(g, [act("install"), "202"], [act("cancel"), "200", cancelled], [act("cancel"), "200", cancelled])
    expect((await entry(g)).operation.error).toBeUndefined()
    expect(g.llm.config().active["llm"]).toBe(CHAT_MODEL)
  })

  test("can be cancelled while it waits for another operation", async () => {
    const { g, idle, installing } = await downloading(held().download)
    const other = await Effect.runPromise(acquireOperation(g.root.dir, "test"))
    const install = manage(g, [act("install"), "202", `"state":"running"`])
    expect(await waitFor(5000, () => installing() === OTHER)).toBe(true)
    const cancel = manage(g, [act("cancel"), "200", `"state":"cancelled"`])
    await Bun.sleep(100)
    await Effect.runPromise(other.release)
    await Promise.all([install, cancel])
    await idle()
    expect(recorded(g)[OTHER].state).toBe("cancelled")
  })

  test("that fails says why, and whether a part is kept to go on from", async () => {
    let left = ""
    const { g, idle } = await downloading((spec, dir) => {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(join(dir, spec.artifacts[0]!.filename) + ".partial", left)
      return Effect.fail(new HTTPStatusError({ code: 401, status: "401 Unauthorized" }))
    })
    for (const [part, continues] of [
      ["", false],
      ["some", true]
    ] as const) {
      left = part
      await manage(g, [act("install"), "202"])
      await idle()
      const { operation } = await entry(g)
      expect(operation).toMatchObject({ state: "failed", error: { reason: "gated_or_auth_required" } })
      expect(operation.detail.includes("The downloaded part is kept")).toBe(continues)
    }
    expect(recorded(g)[OTHER].error.reason).toBe("gated_or_auth_required")
  })

  test("says what is wrong with a file that is already here, and names no path", async () => {
    let hash: Install.Hash = () => Effect.succeed("0".repeat(64))
    const { g, idle } = await downloading((spec, dir, o) =>
      Install.model(spec, dir, { ...o, hash, fetch: async () => new Response(null, { status: 404 }) })
    )
    const weights = g.cat.byId(OTHER)!.artifacts[0]!
    fs.mkdirSync(g.root.modelsDir("llm"), { recursive: true, mode: 0o700 })
    installSparse(g.root.modelsDir("llm"), g.cat.byId(OTHER)!)
    const failed = async () => {
      await manage(g, [act("install"), "202"])
      await idle()
      const { operation } = await entry(g)
      expect(JSON.stringify(operation)).not.toContain(g.root.dir)
      return operation
    }
    hash = (path) => Effect.fail(new FileSystemError({ path, code: "EIO", message: `EIO: read '${path}'` }))
    expect(await failed()).toMatchObject({
      state: "failed",
      detail: `Could not check ${weights.filename}: reading it failed (EIO). The file is kept. If this happens again, check the disk. To try again, run "local-base models install ${OTHER}".`,
      error: { reason: "check_failed" }
    })
    expect(fs.existsSync(file(g, OTHER))).toBe(true)

    hash = () => Effect.succeed("0".repeat(64))
    const { note, error } = await failed()
    expect(error).toEqual({ reason: "not_found" })
    for (const said of [weights.filename, "had to be downloaded again", weights.sha256, "0".repeat(64)])
      expect(note).toContain(said)
    expect(recorded(g)[OTHER].note).toBe(note)
  })

  test("still says that two reads of a file differed once it is installed", async () => {
    const weights = builtInEntries().find((e) => e["modelId"] === OTHER) as unknown as Spec
    const sums = ["0".repeat(64), weights.artifacts[0]!.sha256]
    const { g, idle } = await downloading((spec, dir, o) =>
      Install.model(spec, dir, { ...o, hash: () => Effect.sync(() => sums.shift() ?? "") })
    )
    fs.mkdirSync(g.root.modelsDir("llm"), { recursive: true, mode: 0o700 })
    installSparse(g.root.modelsDir("llm"), g.cat.byId(OTHER)!)
    await manage(g, [act("install"), "202"])
    await idle()
    const { operation } = await entry(g)
    expect(operation).toMatchObject({ state: "complete", note: expect.stringContaining("two different results") })
  })

  test("is interrupted by a shutdown, whether or not the gateway had time to say so", async () => {
    const interrupted = { state: "failed", error: { reason: "interrupted" } }
    const { g } = await downloading(held().download)
    await manage(g, [act("install"), "202"])
    await Effect.runPromise(g.server.stopManagement(20))
    expect((await entry(g)).operation).toMatchObject(interrupted)
    const running = { action: "install", state: "running", detail: "x", downloadedBytes: 5, totalBytes: 9 }
    const { g: next } = await downloading(held().download, async ({ root }) => {
      fs.mkdirSync(join(root.dir, "runtime"), { recursive: true, mode: 0o700 })
      const old = { ...running, state: "failed" }
      const operations = { [OTHER]: running, [CHAT_MODEL]: old, gone: null }
      const path = join(root.dir, "runtime", "model-operations.json")
      fs.writeFileSync(path, JSON.stringify({ version: 1, operations }), { mode: 0o600 })
    })
    expect((await entry(next)).operation).toMatchObject({ ...interrupted, downloadedBytes: 5, totalBytes: 9 })
    expect((await entry(next, CHAT_MODEL)).operation.error).toEqual({ reason: "unknown" })
    expect(recorded(next)[OTHER]).toMatchObject(interrupted)
    await manage(next, [act("cancel"), "200", `"state":"failed"`])
  })
})

test("the default chat models are an order of the enabled ones", async () => {
  const g = await withInstalled(CHAT_MODEL, OTHER)
  await manage(g, [act("enable"), "200"])
  const set = (models: unknown, want: string, ...says: ReadonlyArray<string>) =>
    post(g, DEFAULTS, [HOST, { models }, want, ...says])
  for (const bad of [[DECISION_MODEL], [EMBEDDING_MODEL], ["nope"], [CHAT_MODEL, CHAT_MODEL]])
    await set(bad, "400 invalid_request")
  for (const bad of [undefined, []]) await set(bad, "400 validation_failed")
  await set([OTHER, CHAT_MODEL], "200", `"preferredModelId":"${OTHER}"`)
  expect(g.llm.config()).toMatchObject({ defaultLlms: [OTHER, CHAT_MODEL], active: { llm: CHAT_MODEL } })
  expect((await ask(g, READER, "GET", DEFAULTS)).json.models).toEqual([OTHER, CHAT_MODEL])
  await set([CHAT_MODEL], "200")
  expect(g.llm.config().defaultLlms).toBeUndefined()
  expect(g.llm.config().active["llm"]).toBe(CHAT_MODEL)
})

test("sets one context size for every chat model", async () => {
  const g = await withInstalled(CHAT_MODEL)
  const put = (contextSize: unknown, who = HOST) => ask(g, who, "PUT", "/_localbase/context-size", { contextSize })
  expect((await put(32768)).json).toEqual({ contextSize: 32768, contextMode: "explicit" })
  expect(await savedConfig(g)).toMatchObject({ ctxSize: 32768, ctxMode: "explicit" })
  expect(g.llm.config().ctxSize).toBe(32768)
  for (const bad of [2047, 1.5, "32768", undefined, 1e12]) expect(outcome(await put(bad))).toStartWith("400")
  expect(outcome(await put(4096, READER))).toStartWith("403")
  expect(g.llm.config().ctxSize).toBe(32768)
  expect((await put(null)).json).toEqual({ contextSize: 131072, contextMode: "auto" })
})

test("discovery refuses what it doesn't know", async () => {
  const g = await newGateway()
  const refuse = (body: Body, want: string, ...says: ReadonlyArray<string>) =>
    post(g, DISCOVERY, [HOST, body, want, ...says])
  await refuse({ action: "install-recipe", modelId: "nope" }, "404 model_not_found", "is not in this catalog")
  await refuse({ action: "install-recipe", modelId: CHAT_MODEL }, "400 no_recipe")
  await refuse({ action: "search", query: "q".repeat(3000) }, "413 validation_failed", "2048 byte limit")
  for (const body of [
    [],
    { action: "nothing" },
    { action: "search", kind: "tts" },
    { action: "search", other: 1 },
    { action: "preview" },
    { action: "preview", repo: "ab" },
    { action: "add", repo: "a/b", install: "yes" },
    { action: "add", repo: "a/b", selector: "" },
    { action: "install-recipe" }
  ])
    await refuse(body, "400 validation_failed")
})

test("an import is cancelled by its job, and only an import that exists", async () => {
  const g = await newGateway({ library: await newTestLibrary() })
  const cancel = async (body: object) => outcome(await ask(g, HOST, "POST", IMPORTS, { action: "cancel", ...body }))
  expect(await cancel({ job: "nope" })).toBe("404 import_not_found")
  expect(await cancel({})).toBe("400 validation_failed")
  expect(await cancel({ job: "nope", source: "x" })).toBe("400 validation_failed")
})

test("only a loaded model can be unloaded", async () => {
  const g = await newGateway()
  const unload = async (id: string, query = "") => {
    const a = await ask(g, HOST, "POST", `${MODELS}/${id}/unload${query}`)
    return [outcome(a), a.error.param ?? null]
  }
  expect(await unload(CHAT_MODEL)).toEqual(["404 model_not_loaded", "model"])
  expect(await unload("nope")).toEqual(["404 model_not_found", "model"])
  expect(await unload(CHAT_MODEL, "?wait=maybe")).toEqual(["400 validation_failed", "wait"])
})

describe("placement", () => {
  const PLACEMENT = `${MODELS}/${CHAT_MODEL}/placement`

  test("is a stored choice for the model and a context size for all", async () => {
    const g = await newGateway({ whole: true })
    const put = (body: Body) => ask(g, HOST, "PUT", PLACEMENT, body)
    const automatic = {
      contextMode: "auto",
      contextScope: "all models",
      contextSize: 8192,
      cpuMoeLayers: null,
      gpuLayers: null,
      mode: "auto"
    }
    expect((await ask(g, HOST, "GET", PLACEMENT)).json).toMatchObject({
      requested: automatic,
      loaded: false,
      model: CHAT_MODEL
    })
    expect(outcome(await ask(g, HOST, "GET", `${MODELS}/nope/placement`))).toBe("404 model_not_found")
    for (const [body, param] of [
      [{ contextSize: 2047 }, "contextSize"],
      [`{"contextSize":10000000000000000}`, null],
      [`{"contextSize":9223372036854775808}`, null],
      [{ mode: 7 }, null],
      [{ mode: "gpu", gpuLayers: 3 }, null]
    ] satisfies ReadonlyArray<[Body, string | null]>) {
      const refused = await put(body)
      expect([body, refused.status, refused.error.param ?? null]).toEqual([body, 400, param])
    }
    expect((await put({ other: { contextSize: 1.5 }, contextSize: 4096 })).status).toBe(200)
    expect((await put({ mode: "custom", gpuLayers: 3, contextSize: 4096 })).json.requested).toEqual({
      ...automatic,
      mode: "custom",
      gpuLayers: 3,
      contextSize: 4096,
      contextMode: "explicit"
    })
    expect((await savedConfig(g)).ctxSize).toBe(4096)
    expect((await ask(g, HOST, "DELETE", PLACEMENT)).json.requested.mode).toBe("auto")
  })

  test.each<[string, Request, number, boolean]>([
    ["the same", { mode: "auto" }, 8192, false],
    ["another mode", { mode: "cpu" }, 8192, true],
    ["layers named", { mode: "auto", gpuLayers: 0 }, 8192, true],
    ["another context size", { mode: "auto" }, 4096, true]
  ])("of a loaded model, asked for %s", (_, request, ctxSize, waits) => {
    const loaded = { placementRequest: { mode: "" }, budget: { configured_ceiling: 8192 } } as unknown as LLMPlan
    expect(pendingNextLoad(loaded, request, { ...emptyConfig(), ctxSize })).toBe(waits)
  })

  test("is off without somewhere to keep it", async () => {
    expect(outcome(await ask(await newGateway(), HOST, "GET", PLACEMENT))).toBe("404 route_disabled")
  })
})

describe("the list", () => {
  test("has the catalog, one model at a time too", async () => {
    const g = await newGateway()
    const list = (await ask(g, READER, "GET", MODELS)).json
    expect(list.host.memory.kind).toBe("unified")
    expect(list.data.map((m: { id: string }) => m.id)).toEqual(expect.arrayContaining([CHAT_MODEL, DECISION_MODEL]))
    expect((await ask(g, READER, "GET", `${MODELS}/${CHAT_MODEL}`)).json.id).toBe(CHAT_MODEL)
    const missing = await ask(g, READER, "GET", `${MODELS}/nope`)
    expect([outcome(missing), missing.error.message]).toEqual([
      "404 model_not_found",
      "The model 'nope' does not exist."
    ])
  })

  test("reads an id escaped in the path, and nothing from a bad escape", async () => {
    const g = await newGateway()
    expect((await ask(g, READER, "GET", `${MODELS}/${CHAT_MODEL.replace("-", "%2D")}`)).json.id).toBe(CHAT_MODEL)
    expect(outcome(await ask(g, READER, "GET", `${MODELS}/%zz`))).toBe("404 route_disabled")
  })

  test("says what it couldn't read, and lists the rest", async () => {
    const g = await withInstalled(CHAT_MODEL)
    await Effect.runPromise(g.store.sql`DROP TABLE model_observed_memory`)
    for (const path of [MODELS, `${MODELS}/${CHAT_MODEL}`]) {
      const { status, headers, json } = await ask(g, READER, "GET", path)
      expect([path, status, headers.get("x-localbase-warning")]).toEqual([path, 200, "peak-read-failed"])
      const step = `reading the memory peaks seen for ${CHAT_MODEL}`
      expect(json).toMatchObject({ degraded: true, readProblems: [{ step, reason: "the read failed" }] })
    }
    expect(g.logs.events("models.read-failed").length).toBe(2)
  })

  test("has every import, without its link or path", async () => {
    const library = await newTestLibrary()
    await addImport(library, "hub", "speech", { kind: "huggingface", repo: "org/repo", revision: "abc" }, true)
    await addImport(library, "local", "chat", { kind: "local", path: "/private/m.gguf" }, false)
    const g = await newGateway({ library })
    const none = { capabilities: [], inputModalities: ["text"], toolCalling: null }
    expect((await ask(g, READER, "GET", MODELS)).json.imported).toEqual([
      {
        id: "hub",
        installed: true,
        kind: "tts",
        name: "My hub",
        source: { kind: "huggingface", repo: "org/repo", revision: "abc" },
        tasks: ["speech"],
        ...none,
        toolCalling: false
      },
      {
        ...{ id: "local", installed: false, kind: "llm", name: "My local", source: { kind: "local" }, tasks: ["chat"] },
        ...none
      }
    ])
  })

  test("says which imports use tools, and which don't say", async () => {
    const library = await newTestLibrary()
    await addEachKind(library)
    const g = await newGateway({ library })
    const said = (await ask(g, READER, "GET", MODELS)).json.imported as Array<Record<string, unknown>>
    expect(said.map((m) => [m["id"], m["toolCalling"], m["capabilities"]])).toEqual([
      ["able", true, [{ id: "tool-calling", source: "detected" }]],
      ["plain", false, []],
      ["unsaid", null, []]
    ])
  })
})
