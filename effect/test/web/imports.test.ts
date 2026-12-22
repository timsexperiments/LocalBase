// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Effect, Result, Logger, References } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { CODE_CANCELLED } from "../../src/acquire/limits.ts"
import { CODE_LOCAL_PATH, CODE_PRIVATE_ADDRESS } from "../../src/acquire/client.ts"
import { resolve as acquireResolve } from "../../src/acquire/acquire.ts"
import type { Principal } from "../../src/auth/auth.ts"
import { dir as backendsDir, load as loadBackends } from "../../src/backends/definition.ts"
import { INCOMPATIBLE, LIKELY, SUPPORTED, type Finding } from "../../src/backends/detect.ts"
import type { Recommendation } from "../../src/backends/routing.ts"
import { loadWithFormer } from "../catalog/former.ts"
import { type Library, open as openLibrary } from "../../src/library/library.ts"
import { init } from "../../src/root/root.ts"
import { LOCAL_PATH_IMPORTS_KEY, PRIVATE_IMPORTS_KEY } from "../../src/store/settings.ts"
import { type Store, open as openStore } from "../../src/store/handle.ts"
import type { Deps } from "../../src/web/core.ts"
import { type BackendView, customChoice, type OptionView } from "../../src/web/imports.ts"
import { type ImportRequest, resolveImport } from "../../src/library/imports.ts"
import { makeUI, type WebUI } from "../../src/web/ui.ts"
import { cleanup, run, serve, setEnv, slowSource, tempDir } from "../library/helpers.ts"
import { get, post } from "./harness.ts"

const adminPost = (u: WebUI, path: string, form: Record<string, string>) =>
  post(u, path, form, { edit: (h) => h.set("Sec-Fetch-Site", "same-origin") })

/** inputValue finds a hidden field's value in a page. */
const inputValue = (page: string, name: string): string => {
  const at = page.indexOf(`name="${name}"`)
  if (at < 0) return ""
  const rest = page.slice(at)
  const v = rest.indexOf(`value="`)
  if (v < 0) return ""
  const start = v + `value="`.length
  return rest.slice(start, rest.indexOf(`"`, start))
}

const definition = (id: string, name: string) =>
  `{"schema":"localbase.backend/v1","id":"${id}","name":"${name}","engine":"x","adapter":"process-openai/v1","tasks":["chat"],"formats":["gguf"],` +
  `"capabilities":[],"architectures":{"supported":["x"]},"platforms":[{"os":"darwin","arch":"arm64","accelerator":"metal"}],` +
  `"launch":{"command":"/bin/sh","args":["{port}"],"memory":{"weightsFactor":1,"overheadGb":0,"assumption":"x"}}}`

interface Logged {
  readonly message: string
  readonly attrs: Record<string, unknown>
}

interface BackendPages {
  readonly rootDir: string
  readonly st: Store
  readonly lib: Library
  readonly logs: Array<Logged>
  readonly ui: (...perms: Array<string>) => WebUI
  readonly uiWith: (d: Partial<Deps>, ...perms: Array<string>) => WebUI
}

/** The same UI, keeping what its requests log. */
const logging = (web: WebUI, logs: Array<Logged>): WebUI => {
  const logger = Logger.make(({ message, fiber }) => {
    logs.push({ message: String(message), attrs: fiber.getRef(References.CurrentLogAnnotations) })
  })
  return { ...web, handle: (r, tls) => web.handle(r, tls).pipe(Effect.provide(Logger.layer([logger]))) }
}

const newBackendPages = async (): Promise<BackendPages> => {
  const dir = tempDir()
  setEnv("XDG_RUNTIME_DIR", dir)
  const r = await run(init(join(dir, "root")))
  const st = await run(openStore(r.db))
  const cat = await run(loadWithFormer())
  const lib = await run(openLibrary(r, st, cat, []))
  cleanup(async () => {
    await run(lib.stopImports(5000))
    await run(Effect.ignore(st.close))
  })
  const logs: Array<Logged> = []
  const uiWith = (d: Partial<Deps>, ...perms: Array<string>) => {
    const p: Principal = { kind: "browser-session", id: "browser:someone", name: "", permissions: perms }
    return makeUI({
      library: lib,
      catalog: cat,
      store: st,
      rootDir: r.dir,
      signInEnabled: true,
      principal: () => Effect.succeed(p),
      ...d
    })
  }
  return {
    rootDir: r.dir,
    st,
    lib,
    logs,
    uiWith,
    ui: (...perms) => logging(uiWith({}, ...perms), logs)
  }
}

const events = (logs: ReadonlyArray<Logged>, name: string) =>
  logs.filter((l) => l.attrs.event === name).map((l) => l.attrs)

const NONE_CHOSEN = "LocalBase doesn’t pick a custom backend by itself. Choose one below to run this model."
const NONE_COMPATIBLE = "No backend was detected as compatible. Select a backend to run this model."

const finding = (backendId: string, rating: string): Finding => ({
  backendId,
  variantId: "",
  rating,
  reasons: [],
  warnings: [],
  drops: [],
  install: "",
  missing: []
})

describe("backend choice", () => {
  test("says why no backend is chosen", async () => {
    const root = tempDir()
    fs.mkdirSync(backendsDir(root), { recursive: true, mode: 0o700 })
    fs.writeFileSync(join(backendsDir(root), "my-custom.json"), definition("my-custom", "My custom"), { mode: 0o600 })
    const reg = await run(loadBackends(root))
    const builtIn = reg.all().find((d) => d.builtIn)?.id ?? ""
    expect(reg.get("my-custom")).toBeDefined()
    expect(builtIn).not.toBe("")
    const rec = (...o: Array<Finding>): Recommendation => ({ backendId: "", variantId: "", options: o })
    for (const [name, r, want] of [
      ["a custom backend that can run it", rec(finding("my-custom", SUPPORTED)), true],
      ["a custom backend that likely can", rec(finding("my-custom", LIKELY)), true],
      ["a custom backend that can't", rec(finding("my-custom", INCOMPATIBLE)), false],
      ["only built-ins", rec(finding(builtIn, SUPPORTED)), false],
      ["nothing", rec(), false]
    ] as const)
      expect([name, customChoice(reg, r)]).toEqual([name, want])

    const u = makeUI({ noAuth: true, rootDir: root }).ui
    const render = (v: BackendView): string => {
      const templates = u.page("details")
      if (templates === undefined) throw new Error("no details page")
      return Result.getOrThrow(templates.render("backend-panel", v))
    }
    const opts: Array<OptionView> = [
      {
        ID: "my-custom",
        Name: "My custom",
        Rating: SUPPORTED,
        RatingLabel: "Supported",
        Install: "",
        Reason: "",
        Warnings: undefined,
        Selected: false,
        Recommended: false
      }
    ]
    const view = (custom: boolean): BackendView => ({
      ModelID: "m",
      Mode: "",
      BackendID: "",
      BackendName: "",
      Unavailable: false,
      Rating: "",
      RatingLabel: "",
      Reasons: undefined,
      Warnings: undefined,
      DownloadBytes: 0,
      Recommended: "",
      Options: opts,
      CustomChoice: custom,
      Message: "",
      Error: ""
    })
    const custom = render(view(true))
    expect(custom).toContain(">No backend chosen<")
    expect(custom).toContain(NONE_CHOSEN)
    expect(custom).not.toContain(NONE_COMPATIBLE)
    const at = custom.indexOf(NONE_CHOSEN)
    expect(at).toBeGreaterThanOrEqual(0)
    expect(custom.indexOf(`id="backend-select"`)).toBeGreaterThan(at)
    const none = render(view(false))
    expect(none).toContain(NONE_COMPATIBLE)
    expect(none).not.toContain(NONE_CHOSEN)
    expect(none).not.toContain("No backend chosen")
  })
})

const BACKEND_CHANGED = "audit.model-backend-changed"

describe("backends", () => {
  test("registers backends from this computer only", async () => {
    const p = await newBackendPages()
    const manager = p.ui("models:manage", "models:read", "system:manage", "access:manage")
    const w = await adminPost(manager, "/app/backends", { definition: definition("from-a-page", "x") })
    expect([404, 405]).toContain(w.status)
    const entries = fs.existsSync(backendsDir(p.rootDir)) ? fs.readdirSync(backendsDir(p.rootDir)) : []
    expect(entries).toEqual([])
    const page = await get(manager, "/app/backends")
    expect(page.status).toBe(200)
    for (const want of [
      "registered from this computer only",
      "local-base backends add --file",
      `data-copy-text>local-base backends add --file`,
      `data-copy>Copy</button>`,
      `js/connect.js`
    ])
      expect(page.body).toContain(want)
    expect(page.body).not.toContain(`hx-post="/app/backends"`)
    expect(page.body).not.toContain(`name="definition"`)
  })

  test("has no page or route that changes backends", () => {
    // Nothing a request reaches can register or remove one: no web or gateway source calls them.
    const srcDir = join(import.meta.dir, "../../src")
    const walk = (d: string): Array<string> =>
      fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
        const p = join(d, e.name)
        return e.isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : []
      })
    for (const d of ["web", "gateway", "library"])
      for (const f of walk(join(srcDir, d))) {
        const b = fs.readFileSync(f, "utf8")
        const named =
          /import\s*\{[^}]*\b(add|remove)\b[^}]*\}\s*from\s*"[^"]*backends\/(definition|backends)\.ts"/.test(b)
        const called = ["backends.add(", "backends.remove(", "Backends.add(", "Backends.remove("].some((c) =>
          b.includes(c)
        )
        expect([f, named || called]).toEqual([f, false])
      }
  })

  test("records who chose a model's backend", async () => {
    const p = await newBackendPages()
    const manager = p.ui("models:manage", "models:read")
    const model = "qwen3.6-35b-a3b-iq4_nl_xl"
    const path = "/app/models/backend/" + model
    let w = await adminPost(manager, path, { backend: "llama.cpp-cpu" })
    expect([w.status, w.body.slice(0, 200)]).toEqual([200, w.body.slice(0, 200)])
    w = await adminPost(manager, path, { reset: "1" })
    expect(w.status).toBe(200)
    await adminPost(manager, path, { backend: "planted-value" })
    await adminPost(p.ui("models:read"), path, { backend: "llama.cpp-cpu" })
    const got = events(p.logs, BACKEND_CHANGED)
    expect(got.length).toBe(2)
    for (const [i, want] of [
      { action: "set", backend_id: "llama.cpp-cpu" },
      { action: "reset", backend_id: "" }
    ].entries()) {
      const e = got[i] ?? {}
      expect([e.action, e.backend_id, e.actor_kind, e.actor_id, e.target_kind, e.target_id]).toEqual([
        want.action,
        want.backend_id,
        "browser-session",
        "browser:someone",
        "model",
        model
      ])
    }
    expect(JSON.stringify(p.logs)).not.toContain("planted-value")
  })

  test("chooses a backend with no log", async () => {
    const p = await newBackendPages()
    const u = p.uiWith({}, "models:manage", "models:read")
    const w = await adminPost(u, "/app/models/backend/qwen3.6-35b-a3b-iq4_nl_xl", { backend: "llama.cpp-cpu" })
    expect(w.status).toBe(200)
  })

  test("records an import, and a backend chosen with it", async () => {
    const p = await newBackendPages()
    await run(p.st.setSetting(PRIVATE_IMPORTS_KEY, "on"))
    const src = slowSource()
    const manager = p.ui("models:manage", "models:read")
    const start = async (id: string, backend: string) => {
      let w = await adminPost(manager, "/app/models/import/resolve", {
        source: src + "/m.gguf",
        allow_http: "1",
        id,
        task: "chat"
      })
      const token = inputValue(w.body, "token")
      if (token === "") throw new Error(`no plan: ${w.status} ${w.body.slice(0, 300)}`)
      w = await adminPost(manager, "/app/models/import/start", { token, backend, confirm: "1" })
      expect(w.status).toBe(200)
      expect(w.body).toContain(`id="import-job"`)
    }
    await start("chose", "llama.cpp-cpu")
    await start("auto", "auto")
    await start("none", "")
    const started = events(p.logs, "audit.imports-changed")
    expect(started.map((e) => [e.action, e.actor_id, e.target_kind])).toEqual(
      Array(3).fill(["start", "browser:someone", "import-job"])
    )
    await adminPost(manager, "/app/models/import/cancel", { job: "imp_none" })
    expect(events(p.logs, "audit.imports-refused").map((e) => [e.action, e.status, e.reason])).toEqual([
      ["cancel", 404, "import_not_found"]
    ])
    const got = events(p.logs, BACKEND_CHANGED)
    expect(got.length).toBe(1)
    const e = got[0] ?? {}
    expect([e.action, e.target_id, e.backend_id, e.actor_id]).toEqual([
      "import",
      "chose",
      "llama.cpp-cpu",
      "browser:someone"
    ])
  })
})

describe("imports", () => {
  test("refuses private addresses and local paths until they are allowed", async () => {
    // A configured mirror explicitly allows its host, even when it is on loopback.
    setEnv("HF_ENDPOINT", "")
    const { lib, st } = await newBackendPages()
    let reached = 0
    const srv = serve(() => {
      reached++
      return new Response("")
    })
    const form = (o: Partial<ImportRequest>): ImportRequest => ({
      source: "",
      task: "chat",
      id: "x",
      confirmed: false,
      ...o
    })
    const source = form({ source: srv + "/m.gguf", allowHttp: true, confirmed: true })
    const code = async (f: ImportRequest): Promise<string> => {
      const res = await run(Effect.result(resolveImport(lib, f, "")))
      if (Result.isSuccess(res)) return ""
      // The page shows this text to whoever is signed in, perhaps on a phone.
      expect(res.failure.message).not.toContain("configure")
      expect(res.failure.message).not.toContain("allow-")
      return res.failure.code
    }
    expect(await code(source)).toBe(CODE_PRIVATE_ADDRESS)
    expect(reached).toBe(0)
    const path = form({ source: join(tempDir(), "file.gguf") })
    expect(await code(path)).toBe(CODE_LOCAL_PATH)
    await run(st.setSetting(PRIVATE_IMPORTS_KEY, "on"))
    await run(Effect.result(resolveImport(lib, source, "")))
    expect(reached).toBe(1)
    expect(await code(path)).toBe(CODE_LOCAL_PATH)
    await run(st.setSetting(LOCAL_PATH_IMPORTS_KEY, "on"))
    // Allowed now, so it gets as far as not finding the file.
    expect(await code(path)).toBe("import_unresolved")
  })

  test("describes findings and sizes plainly", async () => {
    const p = await newBackendPages()
    const manager = p.ui("models:manage", "models:read")
    const page = (await get(manager, "/app/models/import")).body
    for (const want of ["From a Hugging Face repository or a direct link.", `placeholder="org/repo or https://…"`])
      expect(page).toContain(want)
    for (const gone of ["a file on the LocalBase machine", "/path/on/the/server"]) expect(page).not.toContain(gone)
    await run(p.st.setSetting(PRIVATE_IMPORTS_KEY, "on"))
    // No Content-Length and no Content-Range: the source doesn't say how big it is.
    const src = serve(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new Uint8Array(1024))
              c.close()
            }
          })
        )
    )
    const w = await adminPost(manager, "/app/models/import/resolve", {
      source: src + "/m.gguf",
      allow_http: "1",
      id: "unsized",
      task: "chat"
    })
    expect(w.body).toContain("Size checked when you confirm")
    expect(w.body).not.toContain("size not reported")
  })

  test("cancels an import job", async () => {
    const p = await newBackendPages()
    const src = slowSource()
    const plan = await run(
      acquireResolve(p.rootDir, {
        source: src + "/stopme.gguf",
        revision: "",
        sha256: "",
        authProfile: "",
        allowHttp: true,
        allowPrivate: true,
        allowLocal: false,
        confirmed: true,
        id: "stopme",
        task: "chat",
        hfToken: ""
      })
    )
    const job = await run(p.lib.startImport(plan, ""))
    const manager = p.ui("models:manage", "models:read")
    // Reading models isn't enough, and neither is a post from elsewhere.
    expect((await adminPost(p.ui("models:read"), "/app/models/import/cancel", { job })).status).toBe(403)
    const bare = await post(manager, "/app/models/import/cancel", { job }, { csrf: false })
    expect(bare.status).toBe(403)
    expect(p.lib.job(job)?.state).toBe("running")
    expect((await adminPost(manager, "/app/models/import/cancel", { job: "imp_nope" })).status).toBe(404)
    // While it runs, its page offers a one-tap cancel for this job.
    let b = (await get(manager, "/app/models/import/jobs/" + job)).body
    for (const want of [">Cancel import</button>", `name="job" value="${job}"`, `hx-post="/app/models/import/cancel"`])
      expect(b).toContain(want)
    // The real one: the same job fragment comes back.
    const w = await adminPost(manager, "/app/models/import/cancel", { job })
    expect(w.status).toBe(200)
    expect(w.body).toContain(`id="import-job"`)
    const deadline = Date.now() + 5000
    while (p.lib.job(job)?.state === "running" && Date.now() < deadline) await Bun.sleep(10)
    expect([p.lib.job(job)?.state, p.lib.job(job)?.errorCode]).toEqual(["cancelled", CODE_CANCELLED])
    b = (await get(manager, "/app/models/import/jobs/" + job)).body
    expect(b).toContain("was cancelled")
    expect(b).not.toContain("Cancel import")
    // The job's own card says it calmly: it isn't shown as a failure.
    const at = b.indexOf(`id="import-job"`)
    expect(at).toBeGreaterThanOrEqual(0)
    let card = b.slice(at)
    const end = card.indexOf("</div>")
    if (end >= 0) card = card.slice(0, end)
    expect(card).not.toContain("The import failed")
    expect(card).not.toContain(`role="alert"`)
  })
})

describe("shared audit lines", () => {
  test("writes one audit line per backend change", async () => {
    const p = await newBackendPages()
    const manager = p.ui("models:manage", "models:read")
    const path = "/app/models/backend/qwen3.6-35b-a3b-iq4_nl_xl"
    for (const form of [{ backend: "llama.cpp-cpu" }, { reset: "1" }]) {
      const w = await adminPost(manager, path, form)
      expect([w.status, w.body.slice(0, 200)]).toEqual([200, w.body.slice(0, 200)])
    }
    const changed = (action: string, backend: string) => ({
      message: "Administration change.",
      attrs: {
        action,
        actor_id: "browser:someone",
        actor_kind: "browser-session",
        backend_id: backend,
        event: BACKEND_CHANGED,
        target_id: "qwen3.6-35b-a3b-iq4_nl_xl",
        target_kind: "model"
      }
    })
    const got = p.logs.filter((l) => l.attrs.event === BACKEND_CHANGED)
    expect(got.map(({ message, attrs }) => ({ message, attrs }))).toEqual([
      changed("set", "llama.cpp-cpu"),
      changed("reset", "")
    ])
  })
})
