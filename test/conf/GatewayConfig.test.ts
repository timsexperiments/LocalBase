// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The settings `serve` resolves: the store opens the root's database, the config row is loaded, and the
 * LOCALBASE_* overrides apply.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { ConfigProvider, Effect } from "effect"
import { SqlClient } from "effect/sql"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { databaseLayer, GatewayConfig, layer, type ServeFlags } from "../../src/conf/GatewayConfig.ts"
import { rootPaths } from "../../src/root/paths.ts"
import { cleanupStack, makeRoot, MODEL } from "../fixture.ts"
import { cleanUpAfterAll, testEnv } from "../store/helpers.ts"

cleanUpAfterAll()

const cleanup = cleanupStack()
afterEach(cleanup.run)

const configuredRoot = (assignment?: string) => {
  const made = makeRoot()
  cleanup.add(made.cleanup)
  if (assignment !== undefined) {
    const db = new Database(join(made.root, "local-base.db"))
    db.run(`UPDATE config SET ${assignment}`)
    db.close()
  }
  return made.root
}

const withEnv = <A, E>(e: Effect.Effect<A, E>, env: Record<string, string> = {}) =>
  e.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...testEnv, ...env } }))))

const settings = (flags: ServeFlags, env?: Record<string, string>) =>
  Effect.runPromise(withEnv(Effect.service(GatewayConfig).pipe(Effect.provide(layer(flags))), env))

const refusal = (flags: ServeFlags, env?: Record<string, string>) => settings(flags, env).then(() => "accepted", String)

describe("the gateway's database", () => {
  test("with no -shm file is opened as the store does: migrated, writable and in write-ahead logging", async () => {
    const root = configuredRoot()
    expect(existsSync(join(root, "local-base.db-shm"))).toBe(false)
    const written = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`UPDATE config SET ctx_size = 32768`
      const mode = yield* sql`PRAGMA journal_mode`
      return [...(yield* sql`SELECT id, ctx_size FROM config`), ...mode]
    }).pipe(Effect.provide(databaseLayer(rootPaths(root))))
    expect(await Effect.runPromise(withEnv(written))).toEqual([
      { id: "default", ctx_size: 32768 },
      { journal_mode: "wal" }
    ])
  })

  test("that doesn't exist says how to make one, and isn't made", async () => {
    const root = join(tmpdir(), "nonexistent-lb-root")
    const opened = Effect.void.pipe(Effect.provide(databaseLayer(rootPaths(root))))
    expect(String(await Effect.runPromiseExit(withEnv(opened)))).toContain("run `local-base configure` first")
    expect(existsSync(root)).toBe(false)
  })
})

describe("the settings a gateway serves with", () => {
  test("are the saved row, then the environment, then the flags", async () => {
    const root = configuredRoot()
    expect(await settings({ root })).toMatchObject({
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
    const env = {
      LOCALBASE_HOST: "127.0.0.2",
      LOCALBASE_PORT: "25201",
      LOCALBASE_LLM_HOST: "127.0.0.3",
      LOCALBASE_LLM_PORT: "25202",
      LOCALBASE_CTX_SIZE: "8192"
    }
    const fromEnv = { host: "127.0.0.2", port: 25201, llmHost: "127.0.0.3", llmPort: 25202, ctxSize: 8192 }
    expect(await settings({ root }, env)).toMatchObject(fromEnv)
    const flags = { host: "127.0.0.4", port: 25203, llmHost: "127.0.0.5", llmPort: 25204, ctxSize: 4096 }
    expect(await settings({ root, ...flags }, env)).toMatchObject(flags)
  })

  test.each<[string, string | undefined, Record<string, string>, string]>([
    ["a row with no active model", "active_llm_model = ''", {}, "config active_llm_model is empty"],
    [
      "a row naming a model the catalog doesn't",
      "active_llm_model = 'no-such-model'",
      {},
      "activeLlmModel: must name a catalog llm model with compatible modalities"
    ],
    [
      "a variable out of range",
      undefined,
      { LOCALBASE_CTX_SIZE: "100" },
      "LOCALBASE_CTX_SIZE: must be an integer from 2048 to 2147483647"
    ]
  ])("are refused for %s", async (_, assignment, env, says) => {
    expect(await refusal({ root: configuredRoot(assignment) }, env)).toContain(says)
  })

  test("may turn sign-in off on an open address, which serve refuses", async () => {
    expect(await refusal({ root: configuredRoot(), auth: false, host: "0.0.0.0" })).toBe("accepted")
  })
})
