// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase: connect_audit_test.go, connect_context_test.go and connect_candidates_golden_test.go.
import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { importedDir } from "../../src/acquire/plan.ts"
import { writeUserEntry } from "../../src/catalog/user.ts"
import { CONNECT_SCOPES, connectContext } from "../../src/cmd/connect.ts"
import { openEnv, TestHost } from "../../src/cmd/env.ts"
import { openLibrary } from "../../src/cmd/imports.ts"
import { placementLLM } from "../../src/cmd/placement.ts"
import { readEnv } from "../../src/cmd/readenv.ts"
import { GIB } from "../../src/memory/estimate.ts"
import type { HostProvider } from "../../src/memory/host.ts"
import * as Store from "../../src/store/store.ts"
import { writeMoEGGUF } from "../placement/placementtest.ts"
import * as lab from "./lab.ts"
import { configuredRoot, roomyHost, run, runApp, sandbox } from "./harness.ts"

const box = sandbox()

/** The api-key create records, with their message among the attributes. */
const keyCreatedLines = (dir: string): Array<Record<string, unknown>> =>
  readFileSync(join(dir, "logs", "audit.jsonl"), "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as { eventName: string; message: string; attributes: Record<string, unknown> }) // a record
    .filter((ev) => ev.eventName === "audit.api-key-changed" && ev.attributes["action"] === "create")
    .map((ev) => ({ ...ev.attributes, message: ev.message }))

/** The data of a --json envelope. */
const data = (out: string): Record<string, unknown> =>
  (JSON.parse(out.slice(out.indexOf("{")).split("\n")[0] ?? "") as { data: Record<string, unknown> }).data // the envelope

describe("connect_audit_test.go", () => {
  // connect --create-key logs the key it creates in the line keys create writes for the same key: the same
  // message and attributes, its actor_id and its scopes among them. Only the key's id differs.
  test("TestConnectLogsTheKeyItCreatesAsKeysCreateDoes", async () => {
    const dir = await configuredRoot(box.path())
    expect((await runApp(["--root", dir, "--json", "connect", "curl", "--create-key"])).code).toBe(0)
    const made = await runApp([
      "--root",
      dir,
      "--json",
      "keys",
      "create",
      "--name",
      "k",
      "--scopes",
      CONNECT_SCOPES.join(",")
    ])
    expect(made.code).toBe(0)
    const lines = keyCreatedLines(dir)
    expect(lines.length).toBe(2)
    const [connect, keys] = [{ ...lines[0] }, { ...lines[1] }]
    expect(connect["scopes"]).toBe("inference:chat,models:read")
    expect(connect["actor_id"]).toBe("")
    expect(connect["target_id"]).not.toBe(keys["target_id"])
    delete connect["target_id"]
    delete keys["target_id"]
    expect(connect).toEqual(keys)
  })
})

describe("connect_context_test.go", () => {
  // With no gateway running, connect plans an imported chat model through the library, as the page does,
  // and gives its real context.
  test("TestConnectGivesAnImportedModelsContext", async () => {
    const host = roomyHost()
    const tmp = box.path("tmp")
    mkdirSync(tmp, { recursive: true })
    const dir = await configuredRoot(join(tmp, "root"), host)
    const weights = join(tmp, "ctx-weights-q4_k_m.gguf")
    writeMoEGGUF(weights, 1 << 20)
    const imported = await runApp(
      ["--root", dir, "models", "import", weights, "--task", "chat", "--id", "ctx-import", "--name", "Ctx"],
      host
    )
    expect({ code: imported.code, out: imported.out }).toEqual({ code: 0, out: imported.out })

    const { planned, got } = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const e = yield* openEnv(dir)
          const lib = yield* openLibrary(e)
          const { llm } = yield* placementLLM(e, lib)
          const plan = yield* llm.plan("ctx-import")
          return { planned: plan.budget.effective_context, got: yield* connectContext(e, "ctx-import") }
        }).pipe(Effect.provideService(TestHost, host))
      )
    )
    expect(planned).toBeGreaterThan(0)
    expect(got).toEqual({ tokens: planned, planned: true })

    // And connect says the figure is a plan, not the running value: in its overview, beside a client's
    // snippets, and in its JSON.
    const want = `${planned} tokens, as planned without a running gateway`
    const overview = await runApp(["--root", dir, "connect", "--model", "ctx-import"], host)
    expect(overview.code).toBe(0)
    expect(overview.out).toContain("Context: " + want + "\n")
    const client = await runApp(["--root", dir, "connect", "opencode", "--model", "ctx-import"], host)
    expect(client.code).toBe(0)
    expect(client.out).toContain("Context in these snippets: " + want + ".")
    // Only beside snippets that hold the figure: curl's don't.
    const curl = await runApp(["--root", dir, "connect", "curl", "--model", "ctx-import"], host)
    expect(curl.code).toBe(0)
    expect(curl.out).not.toContain("Context in these snippets")
    const json = await runApp(["--root", dir, "--json", "connect", "--model", "ctx-import"], host)
    expect(json.code).toBe(0)
    expect(data(json.stdout)["context"]).toEqual({ tokens: planned, source: "planned" })
    expect(data(json.stdout)["preset"]).toBeUndefined()

    // --context: a smaller figure, checked against the model's, and said to be asked for.
    const smaller = Math.min(planned, 4096)
    const asked = await runApp(
      ["--root", dir, "connect", "opencode", "--model", "ctx-import", "--context", String(smaller)],
      host
    )
    expect(asked.code).toBe(0)
    expect(asked.out).toContain(`"limit": { "context": ${smaller}, "output": ${Math.min(4096, smaller / 2)} }`)
    expect(asked.out).toContain(`Context in these snippets: ${smaller} tokens, as asked. The model's here: ${planned}.`)
    const askedJSON = await runApp(
      ["--root", dir, "--json", "connect", "codex", "--model", "ctx-import", "--context", String(smaller)],
      host
    )
    expect(askedJSON.code).toBe(0)
    expect(data(askedJSON.stdout)["context"]).toEqual({ tokens: smaller, source: "option", model: planned })
    for (const bad of [String(planned + 1), "2047", "0", "-1", "lots"]) {
      const r = await runApp(["--root", dir, "connect", "opencode", "--model", "ctx-import", "--context", bad], host)
      expect(r.code, bad).not.toBe(0)
      expect(r.out, bad).toContain("context")
    }
  }, 60_000)
})

describe("connect presets", () => {
  // Low latency is asked for by name, per client, and refused where a client's configuration cannot carry it.
  test("--preset", async () => {
    const dir = await configuredRoot(box.path())
    const refused: Array<[Array<string>, string]> = [
      [["--preset", "fast"], "is not a preset"],
      [["--preset", "low-latency"], "needs a client: codex, opencode"],
      [["curl", "--preset", "low-latency"], "does not apply to curl"],
      [["continue", "--preset", "low-latency"], "does not apply to continue"]
    ]
    for (const [args, want] of refused) {
      const r = await runApp(["--root", dir, "connect", ...args])
      expect({ code: r.code === 0 ? 0 : 1, has: r.out.includes(want) }, args.join(" ")).toEqual({ code: 1, has: true })
    }
    // Nothing was created by a refused one.
    const keyless = await runApp(["--root", dir, "connect", "curl", "--preset", "low-latency", "--create-key"])
    expect(keyless.code).not.toBe(0)
    expect(keyless.out).not.toContain("Created key")

    const low = await runApp(["--root", dir, "connect", "opencode", "--preset", "low-latency"])
    expect(low.code).toBe(0)
    const doc = JSON.parse(low.stdout) as {
      provider: { localbase: { models: Record<string, { options?: unknown }> } }
    }
    expect(Object.values(doc.provider.localbase.models)[0]?.options).toEqual({
      chat_template_kwargs: { enable_thinking: false }
    })
    expect(low.out).toContain("only shortens replies on chat templates that read enable_thinking")

    const plain = await runApp(["--root", dir, "connect", "opencode", "--preset", "default"])
    const none = await runApp(["--root", dir, "connect", "opencode"])
    expect(plain.code).toBe(0)
    expect(plain.stdout).toBe(none.stdout)
    expect(none.stdout).not.toContain("chat_template_kwargs")

    const codex = await runApp(["--root", dir, "--json", "connect", "codex", "--preset", "low-latency"])
    expect(codex.code).toBe(0)
    expect(data(codex.stdout)["preset"]).toBe("low-latency")
    const codexDefault = await runApp(["--root", dir, "--json", "connect", "codex"])
    expect(data(codexDefault.stdout)["preset"]).toBeUndefined()
    expect(data(codex.stdout)["clients"]).toEqual(data(codexDefault.stdout)["clients"])
  }, 60_000)

  // With no model, there is no context to check a smaller one against.
  test("--context needs a known context", async () => {
    const dir = await configuredRoot(box.path())
    const r = await runApp(["--root", dir, "connect", "opencode", "--context", "4096"])
    expect(r.code).not.toBe(0)
    expect(r.out).toContain("context: the model's context here is not known")
  }, 60_000)
})

describe("connect_candidates_golden_test.go", () => {
  // connect's installed chat models and its default, on the same root as web's candidates golden: two
  // user catalog LLMs (tiny-chat with its file, zero-chat with its one file at 0 bytes and no expected
  // size), a built-in one not installed, and three imports (one with its file, one without, one with
  // tiny-chat's id). No gateway runs, so the default is the active model.
  test("TestConnectCandidatesGolden", async () => {
    const host = roomyHost()
    const dir = await configuredRoot(box.path(), host)
    const builtIn = JSON.parse(
      readFileSync(join(import.meta.dir, "../../../internal/catalog/data/llm/qwen3.5-4b-q4_k_m.json"), "utf8")
    ) as Record<string, unknown> // a catalog entry
    for (const [id, size] of [
      ["tiny-chat", 4],
      ["zero-chat", 0]
    ] as const) {
      await run(
        writeUserEntry(dir, {
          ...builtIn,
          modelId: id,
          displayName: id,
          artifacts: [
            {
              sourcePath: id + ".gguf",
              filename: id + ".gguf",
              expectedSizeBytes: size,
              sha256: "a".repeat(64),
              role: "primary"
            }
          ]
        })
      )
    }
    const llmDir = join(dir, "models", "llm")
    mkdirSync(llmDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(llmDir, "tiny-chat.gguf"), "GGUF", { mode: 0o600 })
    writeFileSync(join(llmDir, "zero-chat.gguf"), "", { mode: 0o600 })
    const variant = [{ id: "q4", artifacts: [{ filename: "w.gguf", role: "weights", required: true }] }]
    await run(
      Effect.scoped(
        Effect.gen(function* () {
          const st = yield* Effect.acquireRelease(Store.open(join(dir, "local-base.db")), (s) => Effect.ignore(s.close))
          const cfg = yield* st.loadConfig()
          cfg.selected["llm"] = ["zero-chat", "qwen3.5-4b-q4_k_m", "tiny-chat"]
          cfg.active["llm"] = "tiny-chat"
          yield* st.saveConfig(cfg)
          for (const id of ["imp-ready", "imp-missing", "tiny-chat"]) {
            yield* st.saveImportedModel(
              id,
              JSON.stringify({ id, tasks: ["chat"], variants: variant, origin: "import" })
            )
          }
        })
      )
    )
    for (const id of ["imp-ready", "tiny-chat"]) {
      const d = importedDir(dir, id)
      mkdirSync(d, { recursive: true, mode: 0o700 })
      writeFileSync(join(d, "w.gguf"), "GGUF", { mode: 0o600 })
    }
    const r = await runApp(["--root", dir, "--json", "connect"], host)
    expect({ code: r.code, out: r.code === 0 ? "" : r.out }).toEqual({ code: 0, out: "" })
    const d = data(r.stdout)
    const listed = (d["models"] ?? []) as Array<string> // connect's JSON
    // A model whose files are all 0 bytes, with no expected size, isn't installed.
    expect(listed).not.toContain("zero-chat")
    const got = "models: " + listed.join(", ") + "\ndefault: " + String(d["model"]) + "\n"
    expect(got).toBe(readFileSync(join(import.meta.dir, "testdata", "connect_candidates.golden"), "utf8"))
  }, 60_000)
})

describe("connect_gateway_context_test.go", () => {
  // With a gateway running, connect asks it for the model's context, and that is the gateway's answer,
  // not one the command line would come to alone.
  test("TestConnectAsksTheRunningGatewayForTheContext", async () => {
    const g = await lab.start(box.path("lab"), { ctxSize: 4096 })
    try {
      const res = await fetch(`${g.base}/v1/models/${lab.CHAT_SMALL}`, {
        headers: { authorization: `Bearer ${g.keys.user}` }
      })
      expect(res.status).toBe(200)
      const m = (await res.json()) as { context_length?: number } // /v1/models/{id}
      const contextLength = m.context_length ?? 0
      expect(contextLength).toBeGreaterThan(0)
      // The computer the lab gateway is told it runs on.
      const host: HostProvider = {
        topology: () => ({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 48 * GIB }),
        snapshot: Effect.succeed({ available: 48 * GIB, pressure: "normal" })
      }
      const { got, alone } = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const e = yield* readEnv(g.root, true)
            const got = yield* connectContext(e, lab.CHAT_SMALL)
            const lib = yield* openLibrary(e)
            const { llm } = yield* placementLLM(e, lib)
            const plan = yield* Effect.result(llm.plan(lab.CHAT_SMALL))
            return { got, alone: Result.isSuccess(plan) ? plan.success.budget.effective_context : 0 }
          }).pipe(Effect.provideService(TestHost, host))
        )
      )
      expect(got).toEqual({ tokens: contextLength, planned: false })
      expect(alone).not.toBe(contextLength)
    } finally {
      await g.stop(30_000)
    }
  }, 120_000)
})
