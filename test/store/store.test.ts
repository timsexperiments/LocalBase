// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the store keeps: its schema, the configuration, API keys and the records about models. */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import * as Store from "../../src/store/store.ts"
import {
  cleanUpAfterAll,
  close,
  known,
  newPath,
  open,
  openReadOnly,
  run,
  runFailure,
  tempDir,
  withStore
} from "./helpers.ts"

cleanUpAfterAll()

const config = (more: Partial<Store.Config> = {}): Store.Config => ({
  ...Store.emptyConfig(),
  root: "/r",
  gatewayHost: "127.0.0.1",
  gatewayPort: 2273,
  llmHost: "127.0.0.1",
  llmPort: 18000,
  ctxSize: 8192,
  ctxMode: "auto",
  sttHost: "127.0.0.1",
  sttPort: 18080,
  parallel: "auto",
  selected: { llm: ["m"] },
  active: { llm: "m" },
  systemReserve: { percent: 15, minimumGb: 8 },
  acceleratorReserve: { percent: 10, minimumGb: 2 },
  ...more
})

describe("the schema", () => {
  const differences = withStore(async (st) => {
    expect(await run(Store.schemaVersion(st.sql))).toBe(Store.SCHEMA_VERSION)
    expect(await run(Store.schemaDifferences(st.sql))).toEqual([])
  })

  test("is the current one in a new database, however it is made, and when reopened", async () => {
    await differences()
    const path = newPath()
    Store.createDatabase(path)
    expect(fs.statSync(path).mode & 0o077).toBe(0)
    expect(() => Store.createDatabase(path)).toThrow()
    for (let i = 0; i < 2; i++)
      await withStore(async (st) => expect(await run(Store.schemaDifferences(st.sql))).toEqual([]), path)()
  })

  test.each([
    ["another program's", ["CREATE TABLE notes (body TEXT)"], "was not made by this version"],
    ["one with an unrelated schema_version", ["CREATE TABLE schema_version (x)"], "was not made by this version"],
    [
      "a newer version's",
      ["CREATE TABLE schema_version (id INTEGER, version INTEGER)", "INSERT INTO schema_version VALUES (1, 99)"],
      "A newer LocalBase wrote this database"
    ],
    [
      "another build's, with this version's number",
      [
        "CREATE TABLE schema_version (id INTEGER, version INTEGER)",
        `INSERT INTO schema_version VALUES (1, ${Store.SCHEMA_VERSION})`,
        "CREATE TABLE config (id TEXT, host TEXT)"
      ],
      "was not made by this version"
    ]
  ])("a database that is %s is refused and not altered", async (_, statements, says) => {
    const path = newPath()
    const db = new Database(path)
    for (const statement of statements) db.run(statement)
    db.close()
    const before = fs.readFileSync(path)
    for (const opened of [Store.open(path), Store.openReadOnly(path)])
      expect((await runFailure(opened)).message).toContain(says)
    expect(fs.readFileSync(path)).toEqual(before)
  })
})

test.each(["a?b", "a#b", "a%41b", "a b"])("the database is the file its path names: %s", async (name) => {
  const parent = tempDir()
  const path = join(parent, name, "local-base.db")
  fs.mkdirSync(dirname(path), { mode: 0o700 })
  await withStore(async (st) => {
    await run(st.setSetting("known", "here"))
    const live = await openReadOnly(path)
    expect([live.stage, await run(live.setting("known"))]).toEqual(["", "here"])
    await close(live)
  }, path)()
  expect(await known(path, openReadOnly)).toBe("here")
  expect([fs.readdirSync(parent), fs.existsSync(path)]).toEqual([[name], true])
})

describe("the configuration", () => {
  const refuseSetting = (st: Store.Store, key: string) =>
    run(
      st.sql.unsafe(
        `CREATE TRIGGER refused BEFORE INSERT ON settings WHEN NEW.key = '${key}' BEGIN SELECT RAISE(ABORT, 'refused'); END`
      )
    )

  test(
    "keeps every field, and the default models follow the selection",
    withStore(async (st) => {
      expect(await run(st.hasConfig())).toBe(false)
      expect((await runFailure(st.loadConfig())).message).toContain("run `local-base configure`")
      const saved = config({
        selected: { llm: ["a", "b", "c"], stt: [], tts: ["t"], image: [], video: [] },
        active: { llm: "a", stt: "", tts: "t", image: "", video: "" },
        allowExperimental: true,
        installMissingModels: true,
        hfToken: "hf_x",
        otelEndpoint: "http://o",
        otelHeaders: "k=v",
        otelSampleRatio: 50,
        defaultLlms: ["b", "gone", "a"]
      })
      await run(st.saveConfig(saved))
      const loaded = await run(st.loadConfig())
      expect(loaded).toEqual({ ...saved, defaultLlms: ["b", "a"] })
      expect(Store.defaultLlmList(loaded)).toEqual(["b", "a"])
      await run(st.saveConfig({ ...saved, defaultLlms: ["a"] }))
      expect(Store.defaultLlmList(await run(st.loadConfig()))).toEqual(["a"])
      Store.cloneConfig(loaded).selected["llm"]?.push("z")
      expect(loaded.selected["llm"]).toEqual(["a", "b", "c"])
    })
  )

  test(
    "is saved with its settings and its restart mark together, or not at all",
    withStore(async (st) => {
      await run(st.saveConfigMarking(config(), { key: "a", value: "1" }))
      const saved = async () => [
        (await run(st.loadConfig())).gatewayPort,
        await run(st.setting("a")),
        await run(st.sql`SELECT pending_static_config FROM config_activation`)
      ]
      const before = await saved()
      await refuseSetting(st, "c")
      const next = config({ gatewayPort: 2274 })
      await runFailure(st.saveConfigMarking(next, { key: "a", value: "9" }, { key: "c", value: "3" }))
      expect(await saved()).toEqual(before)
      await run(st.sql`DROP TABLE settings`)
      await runFailure(st.saveConfig(config({ llmPort: 18001 })))
      expect(await run(st.sql`SELECT llm_port FROM config`)).toEqual([{ llm_port: 18000 }])
    })
  )

  test(
    "a restart is pending until a gateway starts with exactly the saved listener settings",
    withStore(async (st) => {
      const pending = () => run(st.restartPending())
      const [first, moved] = [config(), config({ gatewayPort: 2274 })]
      await run(st.saveConfigMarking(first))
      expect(await pending()).toBe(true)
      await run(st.acknowledgeStatic(moved))
      expect(await pending()).toBe(true)
      await run(st.acknowledgeStatic(first))
      expect(await pending()).toBe(false)
      await run(st.saveConfigMarking(config({ ctxSize: 4096 })))
      expect(await pending()).toBe(false)
      await run(st.saveConfigMarking(moved))
      await run(st.acknowledgeStatic(first))
      expect(await pending()).toBe(true)
      await run(st.acknowledgeStatic(moved))
      await run(st.markRestartPendingUnlessChanged(first))
      expect(await pending()).toBe(false)
    })
  )

  test.each([
    ["gateway_port", "'abc'"],
    ["ctx_size", "1.5"],
    ["allow_experimental", "2"],
    ["selected_tts_models", `'["a", null]'`]
  ])("a damaged %s fails to load, by name", (column, value) =>
    withStore(async (st) => {
      await run(st.saveConfig(config()))
      await run(st.sql.unsafe(`UPDATE config SET ${column} = ${value}`))
      expect((await runFailure(st.loadConfig())).message).toContain(column)
    })()
  )

  test.each([
    ["on", true],
    ["true", false],
    ["ON", false],
    ["", false]
  ])("importing from private addresses set to %p is allowed: %p", (value, want) =>
    withStore(async (st) => {
      expect(await run(st.privateImportsAllowed())).toBe(false)
      await run(st.setSetting(Store.PRIVATE_IMPORTS_KEY, value))
      expect(await run(st.privateImportsAllowed())).toBe(want)
      expect(await run(st.localPathImportsAllowed())).toBe(false)
    })()
  )

  test.each([
    ["+4", 4],
    ["0", undefined],
    ["-1", undefined],
    ["1.5", undefined]
  ])("a whole-number setting of %p reads as %p", (value, want) =>
    withStore(async (st) => {
      await run(st.setSetting(Store.MAX_CONNECTIONS_KEY, value))
      expect(await run(st.settingInt(Store.MAX_CONNECTIONS_KEY))).toBe(want)
    })()
  )
})

describe("API keys", () => {
  test(
    "are random, stored hashed, and stop working when rotated, revoked, expired or deleted",
    withStore(async (st) => {
      const { key, raw } = await run(st.createAPIKey("k", ["models:read"]))
      expect(raw).toMatch(/^lb_[A-Za-z0-9_-]{32}$/)
      expect([key.prefix, key.keyHash]).toEqual([raw.slice(3, 11), Store.hashKey(raw)])
      expect(JSON.stringify(await run(st.sql`SELECT * FROM api_keys`))).not.toContain(raw)
      const idOf = async (secret: string) => (await run(st.resolveAPIKey(secret)))?.id
      expect(await idOf(raw)).toBe(key.id)
      expect(await idOf("lb_" + "A".repeat(32))).toBeUndefined()

      const rotated = (await run(st.rotateAPIKey(key.id))).raw
      expect([await idOf(raw), await idOf(rotated)]).toEqual([undefined, key.id])
      await run(st.setAPIKeyScopes(key.id, ["a", "b"]))
      expect((await run(st.resolveAPIKey(rotated)))?.scopes).toEqual(["a", "b"])
      await run(st.revokeAPIKey(key.id))
      expect(await idOf(rotated)).toBeUndefined()

      const expiring = await run(st.createAPIKeyExpiring("e", [], 2))
      expect(Store.keyActive(expiring.key, Date.now() + 86_400_000)).toBe(true)
      expect(Store.keyActive(expiring.key, Date.now() + 3 * 86_400_000)).toBe(false)
      await run(st.sql`UPDATE api_keys SET expires_at = '2020-01-01T00:00:00Z' WHERE id = ${expiring.key.id}`)
      expect(await idOf(expiring.raw)).toBeUndefined()

      await run(st.deleteAPIKey(key.id))
      expect((await runFailure(st.apiKeyById(key.id))).message).toBe(`API key not found: ${key.id}`)
      expect((await run(st.listAPIKeys())).map((k) => k.name)).toEqual(["e"])
    })
  )

  test(
    "need a name and a positive expiry",
    withStore(async (st) => {
      expect((await runFailure(st.createAPIKey(" ", []))).message).toContain("name")
      expect((await runFailure(st.createAPIKeyExpiring("k", [], -1))).message).toContain("expiry")
    })
  )

  test.each(["not json", '["a", null]'])("one with the damaged permissions %p stops only itself", (scopes) =>
    withStore(async (st) => {
      const good = await run(st.createAPIKey("good", []))
      const bad = await run(st.createAPIKey("bad", []))
      await run(st.sql`UPDATE api_keys SET scopes = ${scopes} WHERE id = ${bad.key.id}`)
      expect((await run(st.resolveAPIKey(good.raw)))?.id).toBe(good.key.id)
      expect((await runFailure(st.resolveAPIKey(bad.raw))).message).toContain("invalid scopes")
    })()
  )
})

describe("records about models", () => {
  test("backend choices and placements last, for each device", async () => {
    const path = newPath()
    await withStore(async (st) => {
      await run(st.setBackendChoice("m", "a", "llama.cpp-cpu", ""))
      await run(st.setBackendChoice("m", "b", "llama.cpp-vulkan", "q4"))
      await run(st.setPlacement("m", "a", { mode: "custom", cpuMoeLayers: 4 }))
    }, path)()
    await withStore(async (st) => {
      expect(await run(st.backendChoice("m", "a"))).toMatchObject({ backendId: "llama.cpp-cpu" })
      expect(await run(st.backendChoice("m", "b"))).toMatchObject({ backendId: "llama.cpp-vulkan", variantId: "q4" })
      expect(await run(st.resetBackendChoice("m", "a"))).toBe(true)
      expect(await run(st.backendChoice("m", "a"))).toBeUndefined()
      expect(await run(st.placement("m", "a"))).toMatchObject({ mode: "custom", cpuMoeLayers: 4 })
      expect(await run(st.placement("m", "b"))).toBeUndefined()
      expect(await run(st.resetPlacement("m", "a"))).toBe(true)
      expect(await run(st.placement("m", "a"))).toBeUndefined()
    }, path)()
  })

  test(
    "capabilities are kept for each file, and the highest peak wins",
    withStore(async (st) => {
      const model = { modelId: "m", artifactSha256: "s" }
      const seen = { capabilities: { z: true, a: false }, inputModalities: ["text", "image"] }
      await run(st.recordRuntimeCapabilities({ ...model, ...seen, buildInfo: "b1" }))
      expect(await run(st.runtimeCapabilitiesFor("m", "s"))).toMatchObject(seen)
      expect(await run(st.runtimeCapabilitiesFor("m", "other"))).toBeUndefined()
      await run(st.recordObservedPeak({ ...model, launchShape: "x", peakBytes: 10, method: "footprint" }))
      await run(st.recordObservedPeak({ ...model, launchShape: "x", peakBytes: 5, method: "vmhwm" }))
      expect(await run(st.observedPeaks("m", "s"))).toMatchObject([{ peakBytes: 10, method: "footprint" }])
      expect(await run(st.forgetObservedPeaks("m"))).toBe(1)
    })
  )

  test(
    "deleting an imported model takes its backend choice with it",
    withStore(async (st) => {
      await run(st.saveImportedModel("i", '{"id":"i"}'))
      await run(st.setBackendChoice("i", "d", "b", ""))
      expect((await run(st.importedModels())).map((m) => m.id)).toEqual(["i"])
      expect((await run(st.importedModelById("i")))?.definition).toBe('{"id":"i"}')
      expect(await run(st.deleteImportedModel("i"))).toBe(true)
      expect(await run(st.backendChoice("i", "d"))).toBeUndefined()
    })
  )
})

describe("one connection", () => {
  const slowly = (st: Store.Store) =>
    st.sql.withTransaction(
      Effect.gen(function* () {
        yield* st.setSetting("x", "1")
        yield* Effect.sleep("20 millis")
        yield* st.setSetting("known", "last")
      })
    )

  test.each<[string, (st: Store.Store) => Effect.Effect<unknown, unknown>]>([
    ["closing", (st) => st.close],
    ["another write", (st) => st.setSetting("known", "after")]
  ])("%s waits for a transaction under way, which commits", async (what, next) => {
    const path = newPath()
    const st = await open(path)
    await run(
      Effect.gen(function* () {
        const transaction = yield* Effect.forkChild(slowly(st))
        yield* Effect.sleep("5 millis")
        yield* next(st)
        yield* Fiber.join(transaction)
      })
    )
    await close(st)
    expect(await known(path)).toBe(what === "closing" ? "last" : "after")
  })

  test(
    "a read error says what SQLite said",
    withStore(async (st) => {
      const cause = await runFailure(st.sql`SELECT * FROM no_such_table`)
      const e = new Store.ReadError({ step: "reading peaks", cause, kind: Store.READ_PEAKS })
      expect(e.message).toBe("reading peaks: no such table: no_such_table")
    })
  )
})
