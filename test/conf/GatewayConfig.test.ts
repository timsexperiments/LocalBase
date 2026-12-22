// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The settings `serve` resolves: the store opens the root's database, the config row is loaded, and the
 * LOCALBASE_* overrides apply.
 */
import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { ConfigProvider, Effect } from "effect"
import { SqlClient } from "effect/sql"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { databaseLayer, GatewayConfig, layer, type ServeFlags } from "../../src/conf/GatewayConfig.ts"
import { rootPaths } from "../../src/root/paths.ts"
import { makeRoot, MODEL } from "../fixture.ts"
import { cleanUpAfterAll, testEnv } from "../store/helpers.ts"

cleanUpAfterAll()

const provideEnv = (env: Record<string, string>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...testEnv, ...env } })))

const settings = (flags: ServeFlags, env: Record<string, string> = {}) =>
  Effect.runPromiseExit(Effect.service(GatewayConfig).pipe(Effect.provide(layer(flags)), provideEnv(env)))

const setRow = (root: string, assignment: string) => {
  const db = new Database(join(root, "local-base.db"))
  try {
    db.run(`UPDATE config SET ${assignment}`)
  } finally {
    db.close()
  }
}

const withRoot = async (fn: (root: string) => Promise<void>) => {
  const { root, cleanup } = makeRoot()
  try {
    await fn(root)
  } finally {
    cleanup()
  }
}

describe("the gateway's database", () => {
  test("opens a WAL database with no -shm file as the store does: migrated and writable", () =>
    withRoot(async (root) => {
      const db = join(root, "local-base.db")
      expect(existsSync(`${db}-shm`)).toBe(false)
      const program = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const rows = yield* sql<{ id: string }>`SELECT id FROM config`
        yield* sql`UPDATE config SET ctx_size = 32768`
        const mode = yield* sql<{ journal_mode: string }>`PRAGMA journal_mode`
        const ctx = yield* sql<{ ctx_size: number }>`SELECT ctx_size FROM config`
        return { rows, mode: mode[0]?.journal_mode, ctx: ctx[0]?.ctx_size }
      }).pipe(Effect.provide(databaseLayer(rootPaths(root))), provideEnv({}))
      expect(await Effect.runPromise(program)).toEqual({ rows: [{ id: "default" }], mode: "wal", ctx: 32768 })
    }))

  test("a root without a database says how to make one", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.provide(Effect.void, databaseLayer(rootPaths("/nonexistent/lb-root"))).pipe(provideEnv({}))
    )
    expect(String(exit)).toContain("run `local-base configure` first")
    expect(existsSync("/nonexistent/lb-root")).toBe(false)
  })
})

describe("resolveSettings", () => {
  test("the saved row, then the environment, then the flags", () =>
    withRoot(async (root) => {
      const saved = await settings({ root })
      if (saved._tag !== "Success") throw new Error(String(saved))
      expect(saved.value).toMatchObject({
        host: "127.0.0.1",
        port: 2273,
        llmHost: "127.0.0.1",
        llmPort: 18000,
        ctxSize: 16384,
        ctxMode: "explicit",
        parallel: "2",
        activeLlm: MODEL,
        selectedLlms: [MODEL]
      })
      const fromEnvironment = {
        LOCALBASE_HOST: "127.0.0.2",
        LOCALBASE_PORT: "25201",
        LOCALBASE_LLM_HOST: "127.0.0.3",
        LOCALBASE_LLM_PORT: "25202",
        LOCALBASE_CTX_SIZE: "8192"
      }
      const env = await settings({ root }, fromEnvironment)
      if (env._tag !== "Success") throw new Error(String(env))
      expect(env.value).toMatchObject({
        host: "127.0.0.2",
        port: 25201,
        llmHost: "127.0.0.3",
        llmPort: 25202,
        ctxSize: 8192
      })
      const fromFlags = { host: "127.0.0.4", port: 25203, llmHost: "127.0.0.5", llmPort: 25204, ctxSize: 4096 }
      const flags = await settings({ root, ...fromFlags }, fromEnvironment)
      if (flags._tag !== "Success") throw new Error(String(flags))
      expect(flags.value).toMatchObject(fromFlags)
    }))

  test("a row with no active LLM is refused", () =>
    withRoot(async (root) => {
      setRow(root, "active_llm_model = ''")
      const exit = await settings({ root })
      expect(exit._tag).toBe("Failure")
      expect(String(exit)).toContain("config active_llm_model is empty")
    }))

  test("a row whose models do not validate against the catalog is refused", () =>
    withRoot(async (root) => {
      setRow(root, "active_llm_model = 'no-such-model'")
      const exit = await settings({ root })
      expect(exit._tag).toBe("Failure")
      expect(String(exit)).toContain(
        `Invalid LocalBase configuration in ${join(root, "local-base.db")}: activeLlmModel: must name a catalog llm model with compatible modalities; activeLlmModel: must also be present in its selected model list. Repair the invalid row or run \`local-base configure\`.`
      )
    }))

  test("a LOCALBASE_* value out of range is bad input", () =>
    withRoot(async (root) => {
      const exit = await settings({ root }, { LOCALBASE_CTX_SIZE: "100" })
      expect(String(exit)).toContain("LOCALBASE_CTX_SIZE: must be an integer from 2048 to 2147483647")
    }))

  test("--no-auth on a wide host is left to serve, which refuses it", () =>
    withRoot(async (root) => {
      const exit = await settings({ root, auth: false, host: "0.0.0.0" })
      expect(exit._tag).toBe("Success")
    }))
})
