// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Get models' discovery, and the Placement card. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { join } from "node:path"
import * as Auth from "../../src/auth/auth.ts"
import type { Principal } from "../../src/auth/auth.ts"
import { load } from "../../src/catalog/catalog.ts"
import * as Store from "../../src/store/store.ts"
import { StepHost, controller, tempDir } from "../runtime/llmtest.ts"
import { type APICall, answer, bodyJSON, get, plainUI, post as htmxPost, wrap } from "./harness.ts"
import type { WebUI } from "../../src/web/ui.ts"

const post = (u: WebUI, path: string, form: Record<string, string>) =>
  htmxPost(u, path, form, { edit: (h) => h.set("Sec-Fetch-Site", "same-origin") })

const searchReply = `{"cached":true,"hits":[
 {"repo":"org/Good-Model-GGUF","url":"https://huggingface.co/org/Good-Model-GGUF","downloads":12345,"license":"apache-2.0","pipelineTag":"text-generation","gated":false,"likely":{"kind":"llm","label":"llm"},
  "preview":{"kind":"llm","defaultPath":"m-Q4_K_M.gguf","choices":[
   {"path":"m-IQ2_XS.gguf","sizeBytes":1000000000,"partCount":1,"quant":"IQ2_XS","modelId":"good-iq2","existing":null,"fit":{"verdict":"fits","minVramGb":2,"message":"Leaves room"}},
   {"path":"m-Q4_K_M.gguf","sizeBytes":2000000000,"partCount":1,"quant":"Q4_K_M","modelId":"good-q4","existing":null,"fit":{"verdict":"fits","minVramGb":3,"message":"Leaves room"}},
   {"path":"m-Q8_0.gguf","sizeBytes":4000000000,"partCount":2,"quant":"Q8_0","modelId":"good-q8","existing":"built-in","fit":{"verdict":"tight","minVramGb":5,"message":"Tight"}}]},
  "reason":null,"catalog":[]},
 {"repo":"org/Locked","url":"https://huggingface.co/org/Locked","downloads":5,"license":null,"pipelineTag":null,"gated":true,"likely":{"kind":"llm","label":"llm"},
  "preview":null,"reason":"Hugging Face requires a token for this repository.","reasonCode":"hub_auth_required","catalog":[]},
 {"repo":"bartowski/Qwen_Qwen3.5-4B-GGUF","url":"https://huggingface.co/bartowski/Qwen_Qwen3.5-4B-GGUF","downloads":9,"license":null,"pipelineTag":null,"gated":false,"likely":{"kind":"llm","label":"llm"},"preview":null,"reason":null,"catalog":[]}]}`

/** fakeDiscovery answers /_localbase/model-discovery like the gateway. */
class FakeDiscovery {
  sent: Array<Record<string, unknown>> = []
  reply: Record<string, string> = { search: searchReply }
  fail: Record<string, string> = {}
  call: APICall = (p, method, path, _ct, body) => {
    if (path !== "/_localbase/model-discovery" || method !== "POST" || !Auth.can(p, "models:manage")) {
      return answer(403, `{"error":{"message":"forbidden"}}`)
    }
    const input = bodyJSON(body)
    this.sent.push(input)
    const action = String(input.action)
    const e = this.fail[action]
    if (e !== undefined) return answer(400, e)
    return answer(200, this.reply[action] ?? "")
  }
}

const discoverUI = async (...perms: Array<string>) => {
  const p: Principal = { kind: "browser-session", id: "u", name: "", permissions: perms }
  const f = new FakeDiscovery()
  const cat = await Effect.runPromise(load(tempDir()))
  const u = plainUI({ signInEnabled: true, principal: () => Effect.succeed(p), call: wrap(f.call), catalog: cat })
  return { u, f }
}

describe("discover", () => {
  test("searches and lists results with their downloads", async () => {
    const { u, f } = await discoverUI("models:read", "models:manage")
    const body = (await get(u, "/app/models/get?q=+good+&kind=stt")).body
    expect([f.sent[0]?.action, f.sent[0]?.query, f.sent[0]?.kind]).toEqual(["search", "good", "stt"])
    for (const want of [
      "3 results by downloads (from the local cache)",
      "12.3k downloads",
      `value="m-Q4_K_M.gguf" data-choice="hit-0-f0" data-fit="Fits"`,
      "Suggested download · Q4_K_M",
      "Low quality: prefer Q4 or a smaller model",
      "2 parts, total",
      "Already in catalog",
      `href="/app/models/m/good-q8">Open existing catalog entry`,
      "Accept terms on Hugging Face",
      "Hugging Face requires a token for this repository. <a",
      `href="/app/settings#hf-token"`,
      "Available in the Local catalog",
      `href="/app/models/m/qwen3.5-4b-q4_k_m"`,
      "Download options"
    ])
      expect(body).toContain(want)
    expect(body).not.toContain(`value="m-IQ2_XS.gguf" data-choice="hit-0-f1" data-fit="Fits" checked`)
    expect(body).toContain(
      `value="m-Q4_K_M.gguf" data-choice="hit-0-f0" data-fit="Fits" data-fit-hint="Leaves room" checked`
    )
    f.fail.search = `{"error":{"message":"Hugging Face rate-limited this search.","code":"hub_rate_limited"}}`
    expect((await get(u, "/app/models/get?q=x")).body).toContain(
      `role="alert">Hugging Face rate-limited this search. <a class="text-accent underline" href="/app/settings#hf-token">`
    )
  })

  test("offers no downloads to someone who can't manage models", async () => {
    const { u, f } = await discoverUI("models:read")
    const body = (await get(u, "/app/models/get?q=good")).body
    expect(body).toContain("Read-only access.")
    expect(body).not.toContain(`role="search"`)
    expect(f.sent).toEqual([])
    const out = await post(u, "/app/models/get/add", { repo: "org/x", selector: "a.gguf" })
    expect(out.body.includes("Forbidden") || f.sent.length === 0).toBe(true)
  })

  test("previews, adds and installs through the API", async () => {
    const { u, f } = await discoverUI("models:read", "models:manage")
    f.reply.preview = `{"preview":{"kind":"llm","defaultPath":null,"choices":[{"path":"only.gguf","sizeBytes":5,"partCount":1,"quant":null,"modelId":"only","existing":null,"fit":null}]}}`
    let out = (await post(u, "/app/models/get/preview", { repo: "org/Other", card: "hit-4" })).body
    expect([f.sent[0]?.action, f.sent[0]?.repo]).toEqual(["preview", "org/Other"])
    for (const want of [
      `id="hit-4-files"`,
      "Selected download · Quantization unknown",
      "Memory fit is unknown.",
      `value="only.gguf" data-choice="hit-4-f0" data-fit="" data-fit-hint="" checked`
    ])
      expect(out).toContain(want)
    out = (await post(u, "/app/models/get/preview", { repo: "org/Other", card: `x" onclick="` })).body
    expect(out).toContain(`id="card-files"`)

    f.reply.add = `{"modelId":"good-q4","displayName":"Good Model Q4_K_M","replaced":false,"operation":{"state":"running"}}`
    out = (
      await post(u, "/app/models/get/add", { repo: "org/Good-Model-GGUF", selector: "m-Q4_K_M.gguf", install: "1" })
    ).body
    const last = () => f.sent[f.sent.length - 1] ?? {}
    expect([last().action, last().selector, last().install, last().repo]).toEqual([
      "add",
      "m-Q4_K_M.gguf",
      true,
      "org/Good-Model-GGUF"
    ])
    expect(out).toContain("Added Good Model Q4_K_M (good-q4); installing now.")
    expect(out).toContain(`href="/app/models/m/good-q4"`)
    f.reply.add = `{"modelId":"good-q4","displayName":"Good Model Q4_K_M","replaced":true,"operation":{"state":"failed","detail":"disk full"}}`
    out = (
      await post(u, "/app/models/get/add", { repo: "org/Good-Model-GGUF", selector: "m-Q4_K_M.gguf", install: "1" })
    ).body
    expect(out).toContain("Updated Good Model Q4_K_M (good-q4).")
    expect(out).toContain("Added, but the install did not start: disk full")
    expect((await post(u, "/app/models/get/add", { repo: "org/x" })).body).toContain("Choose a file to add.")

    f.reply["install-recipe"] = `{"modelId":"rec","displayName":"Recipe Model","operation":{"state":"running"}}`
    out = (await post(u, "/app/models/get/recipe", { modelId: "rec" })).body
    expect(last()).toEqual({ action: "install-recipe", modelId: "rec" })
    expect(out).toContain("Installing Recipe Model (rec).")
  })

  test("answers a catalog row's install in one word", async () => {
    const { u, f } = await discoverUI("models:read", "models:manage")
    f.reply["install-recipe"] = `{"modelId":"rec","displayName":"Recipe Model","operation":{"state":"running"}}`
    const out = (await post(u, "/app/models/get/recipe", { modelId: "rec", compact: "1" })).body
    expect(out).toContain(`<span class="pill pill-ok" role="status">Installing…</span>`)
    expect(out).not.toContain("Recipe Model")
  })
})

const placementState = `{"model":"qwen3.5-4b-q4_k_m",
 "requested":{"mode":"custom","gpuLayers":0,"cpuMoeLayers":null,"contextSize":16384,"contextMode":"explicit","contextScope":"all models"},
 "loaded":true,"pendingNextLoad":true,
 "resolved":{"mode":"auto","platform":"discrete-nvidia","gpuLayers":25,"totalLayers":25,"cpuMoeLayers":4,"hostTensors":24,"hostLayers":[0,1,2,3],
  "hostBytes":1696481280,"freeVramBytes":12476481536,"reserveBytes":536870912,"note":"Experts of layers 0–3 stay in system memory (1.6 GB); everything else is on the GPU.","plannedAt":"2026-10-25T10:00:00Z"},
 "next":{"mode":"custom","platform":"discrete-nvidia","gpuLayers":0,"totalLayers":25,"cpuMoeLayers":0,"hostBytes":12000000000,"note":"Runs on the CPU; uses 11.2 GB of system memory."}}`

const placementUI = async (perms: Array<string>, calls: Array<string>) => {
  const dir = tempDir()
  const st = await Effect.runPromise(Store.open(join(dir, "local-base.db")))
  const cat = await Effect.runPromise(load(""))
  const p: Principal = { kind: "browser-session", id: "u", name: "", permissions: perms }
  const call: APICall = (_p, method, path, _ct, body) => {
    calls.push(`${method} ${path} ${new TextDecoder().decode(body ?? new Uint8Array())}`)
    return answer(200, placementState)
  }
  return plainUI({
    signInEnabled: true,
    principal: () => Effect.succeed(p),
    call: wrap(call),
    catalog: cat,
    store: st,
    rootDir: dir,
    memory: controller(new StepHost(48))
  })
}

describe("placement", () => {
  test("shows where a model runs and why", async () => {
    const u = await placementUI(["models:read", "models:manage"], [])
    const body = (await get(u, "/app/models/m/qwen3.5-4b-q4_k_m")).body
    for (const want of [
      "Placement",
      "Applies on next load",
      "Loaded now",
      "Experts of layers 0–3 stay in system memory",
      "25 of 25 layers on the GPU",
      "Expert weights of layers 0–3 (24 tensors) in system memory",
      "1.6 GB of system memory used by the model",
      "Planned at 2026-10-25T10:00:00Z against 11.6 GB of free GPU memory (0.5 GB kept free)",
      "Next load",
      "Runs on the CPU",
      `<option value="custom" selected>`,
      `name="gpu_layers" type="number" min="0" inputmode="numeric" class="input min-h-11" value="0"`,
      "shared by all models",
      "apply the next time the model loads"
    ])
      expect(body).toContain(want)
    const card = body.slice(body.indexOf("placement-card")).toLowerCase()
    for (const banned of ["faster", "slower", "tok/s", "speed"]) expect(card).not.toContain(banned)
    const reader = (await get(await placementUI(["models:read"], []), "/app/models/m/qwen3.5-4b-q4_k_m")).body
    expect(reader).toContain("Loaded now")
    expect(reader).not.toContain(`hx-post="/app/models/placement/`)
  })

  test("saves and resets placement", async () => {
    const calls: Array<string> = []
    const u = await placementUI(["models:read", "models:manage"], calls)
    const send = (form: Record<string, string>) =>
      post(u, "/app/models/placement/qwen3.5-4b-q4_k_m", form).then((w) => w.body)
    calls.length = 0
    const out = await send({
      action: "save",
      mode: "custom",
      gpu_layers: "10",
      cpu_moe_layers: "",
      context_size: "32768",
      context_size_was: "16384"
    })
    const put = calls.find((c) => c.startsWith("PUT ")) ?? ""
    const sent = JSON.parse(put.slice(put.indexOf("{"))) as Record<string, unknown>
    expect([sent.mode, sent.gpuLayers, sent.contextSize, sent.cpuMoeLayers]).toEqual(["custom", 10, 32768, undefined])
    expect(out).toContain("applies the next time the model loads")
    calls.length = 0
    await send({ action: "save", mode: "auto", context_size: "16384", context_size_was: "16384" })
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.join("\n")).not.toContain("contextSize")
    calls.length = 0
    await send({ action: "reset" })
    expect(calls[0]?.startsWith("DELETE /_localbase/models/qwen3.5-4b-q4_k_m/placement")).toBe(true)
  })
})
