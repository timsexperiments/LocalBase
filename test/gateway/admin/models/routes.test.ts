// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The model routes answered by a Handler alone: default models, unload refusals, management, discovery,
 * placement, metadata and imports.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { defaultChatModelsAPI } from "../../../../src/gateway/admin/models/defaultModels.ts"
import { parseDiscovery, modelDiscoveryAPI } from "../../../../src/gateway/admin/models/discovery.ts"
import { safeFile } from "../../../../src/library/files.ts"
import { Handler } from "../../../../src/gateway/admin/models/handler.ts"
import { INTERRUPTED_DETAIL } from "../../../../src/library/management.ts"
import { storedPlacement } from "../../../../src/library/placementChange.ts"
import { authProfilesAPI, backendsAPI, modelImportsAPI } from "../../../../src/gateway/admin/models/imports.ts"
import { modelManagementAPI } from "../../../../src/gateway/admin/models/management.ts"
import { modelMetadata, pathUnescape } from "../../../../src/gateway/admin/models/metadata.ts"
import { pendingNextLoad, placementRuntimeState } from "../../../../src/gateway/admin/models/placement.ts"
import { Result } from "effect"
import {
  ADMIN,
  anonymous,
  at,
  call,
  CHAT_MODEL,
  installSparse,
  newModelsHarness,
  OTHER_CHAT_MODEL,
  READER
} from "./harness.ts"
import { addImport, newTestLibrary } from "../../../library/helpers.ts"
import { rfc3339Local } from "../../../../src/shared/time.ts"

const DECISION_MODEL = "qwen3-reranker-0.6b-q8_0"

describe("default chat models", () => {
  test("the default chat models API", async () => {
    const m = await newModelsHarness()
    // Both chat models enabled, as the gateway's test configures them.
    await Effect.runPromise(
      m.h.management.updateConfig((c) => {
        c.selected["llm"] = [CHAT_MODEL, OTHER_CHAT_MODEL]
        return Result.succeed(undefined)
      })
    )
    const route = defaultChatModelsAPI(m.h)
    const get = await call(route, "GET", "/_localbase/default-chat-models")
    expect(get.status).toBe(200)
    expect(at(get.json, "models.0")).toBe(CHAT_MODEL)
    expect(get.headers.get("cache-control")).toBe("no-store")
    expect(get.text.startsWith(`{"effective":{"modelId":`)).toBe(true)
    const decision = m.cat.all().find((s) => s.llmRuntime?.capability === "decision-only")?.modelId ?? DECISION_MODEL
    const embedding = m.cat.all().find((s) => s.llmRuntime?.capability === "embedding-only")?.modelId ?? "nope"
    for (const bad of [
      `{}`,
      `{"models":[]}`,
      `{"models":["${decision}"]}`,
      `{"models":["nope"]}`,
      `{"models":["${CHAT_MODEL}","${CHAT_MODEL}"]}`,
      `{"models":["${embedding}"]}`
    ]) {
      expect((await call(route, "POST", "/_localbase/default-chat-models", bad)).status).toBe(400)
    }
    const unknown = await call(route, "POST", "/_localbase/default-chat-models", `{"models":["nope"]}`)
    expect(at(unknown.json, "error.code")).toBe("invalid_request")
    // Two chat models: a list. The first becomes the preferred model.
    const two = await call(route, "POST", "/", `{"models":["${OTHER_CHAT_MODEL}","${CHAT_MODEL}"]}`)
    expect(two.status).toBe(200)
    expect(two.text).toContain(`"preferredModelId":"${OTHER_CHAT_MODEL}"`)
    // A list leaves activeLlmModel alone.
    let got = m.llm.config()
    expect(got.defaultLlms).toEqual([OTHER_CHAT_MODEL, CHAT_MODEL])
    expect(got.active["llm"]).toBe(CHAT_MODEL)
    // One model: the active model alone, no list.
    expect((await call(route, "POST", "/", `{"models":["${CHAT_MODEL}"]}`)).status).toBe(200)
    got = m.llm.config()
    expect(got.defaultLlms).toBeUndefined()
    expect(got.active["llm"]).toBe(CHAT_MODEL)
  })

  test("permissions and methods", async () => {
    const m = await newModelsHarness()
    const route = defaultChatModelsAPI(m.h)
    m.caller = anonymous
    const r401 = await call(route, "GET", "/")
    expect(r401.status).toBe(401)
    expect(r401.headers.get("cache-control")).toBeNull()
    m.caller = READER
    expect((await call(route, "POST", "/", `{"models":["${CHAT_MODEL}"]}`)).status).toBe(403)
    const r405 = await call(route, "PUT", "/")
    expect(r405.status).toBe(405)
    expect(r405.headers.get("allow")).toBe("GET, POST")
    expect(r405.headers.get("cache-control")).toBe("no-store")
  })
})

describe("model management", () => {
  test("GET lists the catalog with install state", async () => {
    const m = await newModelsHarness()
    installSparse(m, CHAT_MODEL)
    const r = await call(modelManagementAPI(m.h), "GET", "/_localbase/model-management")
    expect(r.status).toBe(200)
    expect(r.text.startsWith(`{"storage":{"availableBytes":`)).toBe(true)
    expect(at(r.json, "canManage")).toBe(true)
    const models = at(r.json, "models") as Array<Record<string, unknown>>
    const chat = models.find((e) => e["id"] === CHAT_MODEL)!
    expect(Object.keys(chat)).toEqual([
      "id",
      "installed",
      "installedBytes",
      "downloadBytes",
      "enabled",
      "active",
      "canInstall",
      "installUnavailableReason",
      "operation"
    ])
    expect(chat["installed"]).toBe(true)
    expect(chat["active"]).toBe(true)
    expect(chat["enabled"]).toBe(true)
    // Selected and installed: an install would disturb it.
    expect(chat["installUnavailableReason"]).toBe(
      "Disable this model and wait for the runtime to release it before installing."
    )
    const other = models.find((e) => e["id"] === OTHER_CHAT_MODEL)!
    expect(other["installed"]).toBe(false)
    expect(other["enabled"]).toBe(false)
    m.caller = READER
    expect(at((await call(modelManagementAPI(m.h), "GET", "/")).json, "canManage")).toBe(false)
  })

  test("refusals", async () => {
    const m = await newModelsHarness()
    const route = modelManagementAPI(m.h)
    m.caller = anonymous
    expect((await call(route, "GET", "/")).status).toBe(401)
    m.caller = ADMIN
    expect((await call(route, "DELETE", "/")).status).toBe(405)
    for (const bad of [
      "",
      "[]",
      `{"modelId":"x"}`,
      `{"modelId":"","action":"install"}`,
      `{"modelId":"x","action":"explode"}`,
      `{"modelId":"x","action":"install","extra":1}`,
      `{"modelId":"${"x".repeat(201)}","action":"install"}`
    ]) {
      const r = await call(route, "POST", "/", bad)
      expect(r.status).toBe(400)
      expect(at(r.json, "error.message")).toBe("Invalid model management payload.")
    }
    const big = await call(route, "POST", "/", `{"modelId":"${"x".repeat(1100)}","action":"install"}`)
    expect(big.status).toBe(413)
    expect(big.headers.get("connection")).toBe("close")
    const unknown = await call(route, "POST", "/", `{"modelId":"nope","action":"install"}`)
    expect(unknown.status).toBe(400)
    expect(at(unknown.json, "error.code")).toBe("invalid_request")
    expect(at(unknown.json, "error.message")).toBe("Unknown catalog model.")
    const notInstalled = await call(route, "POST", "/", `{"modelId":"${OTHER_CHAT_MODEL}","action":"enable"}`)
    expect(notInstalled.status).toBe(409)
    expect(at(notInstalled.json, "error.message")).toBe("Install the model first.")
    const cancel = await call(route, "POST", "/", `{"modelId":"${OTHER_CHAT_MODEL}","action":"cancel"}`)
    expect(cancel.status).toBe(409)
    expect(at(cancel.json, "error.message")).toBe("No installation of this model is running.")
    // Only the local CLI's cancel goes through without models:manage.
    m.caller = READER
    expect((await call(route, "POST", "/", `{"modelId":"${OTHER_CHAT_MODEL}","action":"cancel"}`)).status).toBe(403)
    m.caller = anonymous
    m.localCli = true
    expect((await call(route, "POST", "/", `{"modelId":"${OTHER_CHAT_MODEL}","action":"cancel"}`)).status).toBe(409)
    expect((await call(route, "POST", "/", `{"modelId":"${OTHER_CHAT_MODEL}","action":"enable"}`)).status).toBe(403)
  })

  test("enable, activate and disable", async () => {
    const m = await newModelsHarness()
    installSparse(m, CHAT_MODEL)
    installSparse(m, OTHER_CHAT_MODEL)
    const route = modelManagementAPI(m.h)
    const post = (action: string, id = OTHER_CHAT_MODEL) =>
      call(route, "POST", "/", `{"modelId":"${id}","action":"${action}"}`)
    const enabled = await post("enable")
    expect(enabled.status).toBe(200)
    expect(enabled.text).toBe(
      `{"action":"enable","state":"complete","detail":"Complete","downloadedBytes":null,"totalBytes":null}`
    )
    expect(m.llm.config().selected["llm"]).toEqual([CHAT_MODEL, OTHER_CHAT_MODEL])
    // The active LLM can't be disabled while another could take its place.
    const refused = await post("disable", CHAT_MODEL)
    expect(refused.status).toBe(409)
    expect(at(refused.json, "error.message")).toBe("Activate another LLM before disabling the default.")
    expect((await post("activate")).status).toBe(200)
    expect(m.llm.config().active["llm"]).toBe(OTHER_CHAT_MODEL)
    expect((await post("disable", CHAT_MODEL)).status).toBe(200)
    expect(m.llm.config().selected["llm"]).toEqual([OTHER_CHAT_MODEL])
    // Saved, and recorded under the root.
    expect((await Effect.runPromise(m.store.loadConfig())).active["llm"]).toBe(OTHER_CHAT_MODEL)
    const ops = JSON.parse(fs.readFileSync(join(m.root.dir, "runtime", "model-operations.json"), "utf8"))
    expect(ops.version).toBe(1)
    expect(ops.operations[CHAT_MODEL].action).toBe("disable")
  })

  test("the only LLM installed can't be disabled", async () => {
    const m = await newModelsHarness()
    installSparse(m, CHAT_MODEL)
    const r = await call(modelManagementAPI(m.h), "POST", "/", `{"modelId":"${CHAT_MODEL}","action":"disable"}`)
    expect(r.status).toBe(409)
    expect(at(r.json, "error.message")).toBe(
      "This is the only LLM installed, and one must stay the default. Install another LLM and activate it, then disable this one."
    )
  })

  test("uninstall removes what no other model shares, once disabled", async () => {
    const m = await newModelsHarness()
    installSparse(m, CHAT_MODEL)
    installSparse(m, OTHER_CHAT_MODEL)
    const route = modelManagementAPI(m.h)
    const busy = await call(route, "POST", "/", `{"modelId":"${CHAT_MODEL}","action":"uninstall"}`)
    expect(busy.status).toBe(409)
    expect(at(busy.json, "error.message")).toBe(
      "Disable the model and wait for runtime reconciliation before uninstalling."
    )
    const spec = m.cat.byId(OTHER_CHAT_MODEL)!
    const path = join(m.root.modelsDir("llm"), spec.artifacts[0]!.filename)
    const shared = new Set(
      m.cat
        .all()
        .filter((s) => s.modelId !== OTHER_CHAT_MODEL)
        .flatMap((s) => s.artifacts.map((a) => join(m.root.modelsDir(s.kind), a.filename)))
    )
    const r = await call(route, "POST", "/", `{"modelId":"${OTHER_CHAT_MODEL}","action":"uninstall"}`)
    expect(r.status).toBe(200)
    expect(fs.existsSync(path)).toBe(shared.has(path))
  })

  test("an install that would disturb a model in use is refused before it starts", async () => {
    const m = await newModelsHarness()
    installSparse(m, CHAT_MODEL)
    const r = await call(modelManagementAPI(m.h), "POST", "/", `{"modelId":"${CHAT_MODEL}","action":"install"}`)
    expect(r.status).toBe(409)
    expect(at(r.json, "error.code")).toBe("conflict")
    expect(at(r.json, "error.message")).toBe(
      "Disable this model and wait for the runtime to release it before installing."
    )
    // Nothing is left installing.
    const again = await call(
      modelManagementAPI(m.h),
      "POST",
      "/",
      `{"modelId":"${OTHER_CHAT_MODEL}","action":"enable"}`
    )
    expect(at(again.json, "error.message")).toBe("Install the model first.")
  })

  test("an install a stopped gateway left running is reported as interrupted", async () => {
    const m = await newModelsHarness()
    const path = join(m.root.dir, "runtime", "model-operations.json")
    fs.mkdirSync(join(m.root.dir, "runtime"), { recursive: true, mode: 0o700 })
    fs.writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        operations: {
          [OTHER_CHAT_MODEL]: { action: "install", state: "running", detail: "x", downloadedBytes: 5, totalBytes: 9 },
          old: { action: "install", state: "failed", detail: "y", downloadedBytes: null, totalBytes: null },
          gone: null
        }
      }),
      { mode: 0o600 }
    )
    const h = await Effect.runPromise(Handler.make(m.h.opts))
    expect(h.management.operation(OTHER_CHAT_MODEL)).toEqual({
      action: "install",
      state: "failed",
      detail: INTERRUPTED_DETAIL,
      downloadedBytes: 5,
      totalBytes: 9,
      error: { reason: "interrupted" }
    })
    expect(h.management.operation("old")?.error).toEqual({ reason: "unknown" })
    expect(fs.readFileSync(path, "utf8")).toBe(
      `{"operations":{"old":{"action":"install","state":"failed","detail":"y","downloadedBytes":null,"totalBytes":null,"error":{"reason":"unknown"}},` +
        `"${OTHER_CHAT_MODEL}":{"action":"install","state":"failed","detail":"${INTERRUPTED_DETAIL}","downloadedBytes":5,"totalBytes":9,"error":{"reason":"interrupted"}}},"version":1}`
    )
    // A cancel of an install that has ended answers with how it ended.
    const r = await call(modelManagementAPI(h), "POST", "/", `{"modelId":"${OTHER_CHAT_MODEL}","action":"cancel"}`)
    expect(r.status).toBe(200)
    expect(at(r.json, "state")).toBe("failed")
  })

  test("safeFile refuses links and paths outside the root", async () => {
    const m = await newModelsHarness()
    const dir = m.root.modelsDir("llm")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(join(dir, "real"), "x")
    fs.symlinkSync(join(dir, "real"), join(dir, "link"))
    expect(Result.isSuccess(safeFile(m.root.dir, join(dir, "real")))).toBe(true)
    expect(safeFile(m.root.dir, join(dir, "missing"))).toEqual(Result.succeed(undefined))
    const link = safeFile(m.root.dir, join(dir, "link"))
    expect(Result.isFailure(link) && link.failure.message).toBe(
      "Artifact path contains a symlink or a non-file target."
    )
    const outside = safeFile(m.root.dir, "/etc/hosts")
    expect(Result.isFailure(outside) && outside.failure.message).toBe("Artifact must remain inside the model root.")
  })
})

describe("discovery", () => {
  test.each([
    [`{"action":"search"}`, { action: "search", query: "", kind: "llm" }],
    [`{"action":"search","query":"qwen","kind":"stt"}`, { action: "search", query: "qwen", kind: "stt" }],
    [`{"action":"search","kind":"tts"}`, undefined],
    [`{"action":"search","other":1}`, undefined],
    [`{"action":"preview","repo":"a/b"}`, { action: "preview", repo: "a/b" }],
    [`{"action":"preview","repo":"ab"}`, undefined],
    [`{"action":"preview"}`, undefined],
    [`{"action":"add","repo":"a/b","install":true}`, { action: "add", repo: "a/b", install: true }],
    [`{"action":"add","repo":"a/b","install":"yes"}`, undefined],
    [`{"action":"add","repo":"a/b","selector":""}`, undefined],
    [`{"action":"install-recipe","modelId":"m"}`, { action: "install-recipe", modelId: "m" }],
    [`{"action":"install-recipe"}`, undefined],
    [`{"action":"nothing"}`, undefined],
    [`[]`, undefined]
  ])("parseDiscovery %s", (text, want) => {
    const got = parseDiscovery(text)
    if (want === undefined) expect(got).toBeUndefined()
    else expect(got).toMatchObject(want)
  })

  test("the route's refusals", async () => {
    const m = await newModelsHarness()
    const route = modelDiscoveryAPI(m.h)
    m.caller = anonymous
    expect((await call(route, "GET", "/")).status).toBe(401)
    m.caller = ADMIN
    expect((await call(route, "GET", "/")).status).toBe(405)
    expect((await call(route, "POST", "/", `{"action":"what"}`)).status).toBe(400)
    const big = await call(route, "POST", "/", `{"action":"search","query":"${"q".repeat(3000)}"}`)
    expect(big.status).toBe(413)
    expect(at(big.json, "error.message")).toBe("Model discovery body exceeds the 2048 byte limit.")
    const notFound = await call(route, "POST", "/", `{"action":"install-recipe","modelId":"nope"}`)
    expect(notFound.status).toBe(404)
    expect(at(notFound.json, "error.message")).toBe(
      `"nope" is not in this catalog. Update LocalBase or the catalog feed.`
    )
    const noRecipe = await call(route, "POST", "/", `{"action":"install-recipe","modelId":"${CHAT_MODEL}"}`)
    expect(noRecipe.status).toBe(400)
    expect(at(noRecipe.json, "error.code")).toBe("no_recipe")
  })
})

describe("unload", () => {
  test("refusals for a model that isn't loaded", async () => {
    const m = await newModelsHarness()
    const route = (_: string) => modelMetadata(m.h)
    const notLoaded = await call(route(CHAT_MODEL), "POST", `/_localbase/models/${CHAT_MODEL}/unload`)
    expect(notLoaded.status).toBe(404)
    expect(at(notLoaded.json, "error.code")).toBe("model_not_loaded")
    expect(at(notLoaded.json, "error.message")).toBe(`Model '${CHAT_MODEL}' is not loaded.`)
    const unknown = await call(route("nope"), "POST", `/_localbase/models/nope/unload`)
    expect(at(unknown.json, "error.code")).toBe("model_not_found")
    const badWait = await call(route(CHAT_MODEL), "POST", `/_localbase/models/${CHAT_MODEL}/unload?wait=maybe`)
    expect(badWait.status).toBe(400)
    expect(at(badWait.json, "error.param")).toBe("wait")
    expect((await call(route(CHAT_MODEL), "GET", `/_localbase/models/${CHAT_MODEL}/unload`)).status).toBe(405)
    m.caller = READER
    expect((await call(route(CHAT_MODEL), "POST", `/_localbase/models/${CHAT_MODEL}/unload`)).status).toBe(403)
  })
})

describe("placement", () => {
  test("without placement the route is disabled", async () => {
    const m = await newModelsHarness()
    const r = await call(modelMetadata(m.h), "GET", `/_localbase/models/${CHAT_MODEL}/placement`)
    expect(r.status).toBe(404)
    expect(at(r.json, "error.code")).toBe("route_disabled")
    expect(r.headers.get("cache-control")).toBe("no-store")
  })

  test("the stored choice and the shared context size", async () => {
    const m = await newModelsHarness()
    const h = await Effect.runPromise(Handler.make({ ...m.h.opts, placement: storedPlacement(m.store, "dev") }))
    const route = modelMetadata(h)
    const path = `/_localbase/models/${CHAT_MODEL}/placement`
    const get = await call(route, "GET", path)
    expect(get.status).toBe(200)
    expect(at(get.json, "requested")).toEqual({
      contextMode: "auto",
      contextScope: "all models",
      contextSize: 8192,
      cpuMoeLayers: null,
      gpuLayers: null,
      mode: "auto"
    })
    expect([at(get.json, "loaded"), at(get.json, "model")]).toEqual([false, CHAT_MODEL])
    expect((await call(route, "GET", "/_localbase/models/nope/placement")).status).toBe(404)
    const layers = await call(route, "PUT", path, `{"mode":"gpu","gpuLayers":3}`)
    expect(layers.status).toBe(400)
    expect(at(layers.json, "error.code")).toBe("placement_unsupported")
    const small = await call(route, "PUT", path, `{"contextSize":2047}`)
    expect(at(small.json, "error.param")).toBe("contextSize")
    expect((await call(route, "PUT", path, `{"mode":7}`)).status).toBe(400)
    for (const huge of ["10000000000000000", "9223372036854775808"]) {
      expect((await call(route, "PUT", path, `{"contextSize":${huge}}`)).status).toBe(400)
    }
    // A float inside an ignored key is not an int field.
    expect((await call(route, "PUT", path, `{"other":{"contextSize":1.5},"contextSize":4096}`)).status).toBe(200)
    const put = await call(route, "PUT", path, `{"mode":"custom","gpuLayers":3,"contextSize":4096}`)
    expect(put.status).toBe(200)
    expect(at(put.json, "requested.mode")).toBe("custom")
    expect(at(put.json, "requested.gpuLayers")).toBe(3)
    expect(at(put.json, "requested.cpuMoeLayers")).toBeNull()
    expect(at(put.json, "requested.contextMode")).toBe("explicit")
    expect((await Effect.runPromise(m.store.loadConfig())).ctxSize).toBe(4096)
    const del = await call(route, "DELETE", path)
    expect(at(del.json, "requested.mode")).toBe("auto")
    expect((await call(route, "POST", path)).status).toBe(405)
  })

  test("placement-state needs the instance token", async () => {
    const m = await newModelsHarness()
    const r = await call(placementRuntimeState(m.h), "GET", `/_localbase/placement-state?model=${CHAT_MODEL}`)
    expect(r.status).toBe(404)
    expect(r.text).toBe("")
  })

  test("pendingNextLoad counts the placement and the context ceiling", () => {
    const plan = {
      placementRequest: { mode: "" },
      budget: { configured_ceiling: 8192 }
    } as unknown as Parameters<typeof pendingNextLoad>[0] // the two fields the rule reads
    const cfg = { ctxSize: 8192 } as unknown as Parameters<typeof pendingNextLoad>[2] // the field the rule reads
    expect(pendingNextLoad(plan, { mode: "auto" }, cfg)).toBe(false)
    expect(pendingNextLoad(plan, { mode: "cpu" }, cfg)).toBe(true)
    expect(pendingNextLoad(plan, { mode: "auto" }, { ...cfg, ctxSize: 4096 })).toBe(true)
    expect(pendingNextLoad(plan, { mode: "auto", gpuLayers: 0 }, cfg)).toBe(true)
  })

  test("plannedAt is RFC 3339 in seconds", () => {
    expect(rfc3339Local(Date.UTC(2026, 0, 2, 3, 4, 5, 678))).toMatch(/^2026-01-0[12]T\d\d:04:05(Z|[+-]\d\d:\d\d)$/)
  })
})

describe("metadata", () => {
  test("the list and one model", async () => {
    const m = await newModelsHarness()
    const route = modelMetadata(m.h)
    const list = await call(route, "GET", "/_localbase/models")
    expect(list.status).toBe(200)
    expect(list.text.startsWith(`{"data":[`)).toBe(true)
    expect(at(list.json, "object")).toBe("list")
    expect(at(list.json, "host.memory.kind")).toBe("unified")
    const ids = (at(list.json, "data") as Array<{ id: string }>).map((d) => d.id)
    expect(ids).toContain(CHAT_MODEL)
    const one = await call(route, "GET", `/_localbase/models/${CHAT_MODEL}`)
    expect(one.status).toBe(200)
    expect(at(one.json, "id")).toBe(CHAT_MODEL)
    expect(one.text.startsWith(`{"object":`)).toBe(true)
    const missing = await call(route, "GET", "/_localbase/models/nope")
    expect(missing.status).toBe(404)
    expect(at(missing.json, "error.message")).toBe("The model 'nope' does not exist.")
    expect((await call(route, "GET", "/_localbase/models/")).status).toBe(404)
    expect((await call(route, "POST", "/_localbase/models")).status).toBe(405)
  })

  test("the list has every import, without its link or path", async () => {
    const library = await newTestLibrary()
    await addImport(library, "hub", "speech", { kind: "huggingface", repo: "org/repo", revision: "abc" }, true)
    await addImport(library, "local", "chat", { kind: "local", path: "/private/m.gguf" }, false)
    const m = await newModelsHarness(undefined, { library })
    m.caller = READER
    const list = await call(modelMetadata(m.h), "GET", "/_localbase/models")
    expect(at(list.json, "imported")).toEqual([
      {
        id: "hub",
        installed: true,
        kind: "tts",
        name: "My hub",
        source: { kind: "huggingface", repo: "org/repo", revision: "abc" },
        tasks: ["speech"]
      },
      { id: "local", installed: false, kind: "llm", name: "My local", source: { kind: "local" }, tasks: ["chat"] }
    ])
  })

  test("pathUnescape", () => {
    expect(pathUnescape("a%2Fb")).toBe("a/b")
    expect(pathUnescape("a+b")).toBe("a+b")
    expect(pathUnescape("a%zz")).toBeUndefined()
  })
})

describe("imports", () => {
  test("without a library the routes are unavailable", async () => {
    const m = await newModelsHarness()
    for (const route of [backendsAPI(m.h), modelImportsAPI(m.h)]) {
      const r = await call(route, "GET", "/")
      expect(r.status).toBe(503)
    }
    m.caller = READER
    expect((await call(modelImportsAPI(m.h), "GET", "/")).status).toBe(403)
    m.caller = anonymous
    expect((await call(backendsAPI(m.h), "GET", "/")).status).toBe(401)
  })

  test("auth profiles list no secrets", async () => {
    const m = await newModelsHarness()
    const r = await call(authProfilesAPI(m.h), "GET", "/")
    expect(r.status).toBe(200)
    expect(r.text).toBe(`{"profiles":[]}`)
    expect(r.headers.get("cache-control")).toBe("no-store")
  })
})
