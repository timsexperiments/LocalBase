// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Option } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import * as Store from "../../src/store/store.ts"
import { cleanUpAfterAll, close, newPath, open, openReadOnly, run, runFailure, tempDir } from "./helpers.ts"

cleanUpAfterAll()

const config = (): Store.Config => ({
  ...Store.emptyConfig(),
  root: "/r",
  gatewayHost: "127.0.0.1",
  gatewayPort: 2273,
  host: "127.0.0.1",
  port: 18000,
  ctxSize: 8192,
  ctxMode: "auto",
  sttHost: "127.0.0.1",
  sttPort: 18080,
  parallel: "auto",
  selected: { llm: ["m"] },
  active: { llm: "m" },
  systemReserve: { percent: 15, minimumGb: 8 },
  acceleratorReserve: { percent: 10, minimumGb: 2 }
})

describe("the schema", () => {
  const contents = (path: string) => new Uint8Array(fs.readFileSync(path))

  test("a new database has the current version and matches the schema; reopening changes nothing", async () => {
    const path = newPath()
    let st = await open(path)
    expect(await run(Store.schemaVersion(st.sql))).toBe(Store.SCHEMA_VERSION)
    expect(await run(Store.schemaDifferences(st.sql))).toEqual([])
    await close(st)
    st = await open(path)
    expect(await run(Store.schemaDifferences(st.sql))).toEqual([])
    await close(st)
  })

  test("createDatabase makes one the store opens, readable by its owner only", async () => {
    const path = newPath()
    Store.createDatabase(path)
    expect(fs.statSync(path).mode & 0o077).toBe(0)
    const st = await open(path)
    expect(await run(Store.schemaDifferences(st.sql))).toEqual([])
    await close(st)
    expect(() => Store.createDatabase(path)).toThrow()
  })

  test.each([
    ["another program's", ["CREATE TABLE notes (body TEXT)"], "was not made by this version"],
    [
      "an earlier LocalBase's",
      ['CREATE TABLE "__drizzle_migrations" (id INTEGER PRIMARY KEY, hash TEXT)', "CREATE TABLE config (id TEXT)"],
      "was not made by this version"
    ],
    ["a table named schema_version", ["CREATE TABLE schema_version (x)"], "was not made by this version"],
    [
      "a newer version's",
      ["CREATE TABLE schema_version (id INTEGER, version INTEGER)", "INSERT INTO schema_version VALUES (1, 99)"],
      "A newer LocalBase wrote this database"
    ]
  ])("a database of %s is refused and not altered", async (_, statements, says) => {
    const path = newPath()
    const db = new Database(path)
    for (const statement of statements) db.run(statement)
    db.close()
    const before = contents(path)
    for (const opened of [Store.open(path), Store.openReadOnly(path)]) {
      expect((await runFailure(opened)).message).toContain(says)
    }
    expect(contents(path)).toEqual(before)
  })

  test("backend choices persist per device", async () => {
    const path = newPath()
    let st = await open(path)
    expect(await run(st.backendChoice("m", "dev-a"))).toBeUndefined()
    await run(st.setBackendChoice("m", "dev-a", "llama.cpp-cpu", ""))
    await run(st.setBackendChoice("m", "dev-b", "llama.cpp-vulkan", "q4"))
    await close(st)
    st = await open(path)
    const a = await run(st.backendChoice("m", "dev-a"))
    expect([a?.backendId, a?.variantId]).toEqual(["llama.cpp-cpu", ""])
    expect((await run(st.backendChoice("m", "dev-b")))?.variantId).toBe("q4")
    expect(await run(st.resetBackendChoice("m", "dev-a"))).toBe(true)
    expect(await run(st.backendChoice("m", "dev-a"))).toBeUndefined()
    expect(await run(st.backendChoice("m", "dev-b"))).toBeDefined()
    await close(st)
  })
})

describe("the path", () => {
  test("a DSN escapes the path", () => {
    expect(Store.dsn("/a/b c/x.db", "")).toBe("file:///a/b%20c/x.db")
    expect(Store.dsn("/a?b#c%41/é!'()*[]x.db", "mode=ro")).toBe(
      "file:///a%3Fb%23c%2541/%C3%A9%21%27%28%29%2A%5B%5Dx.db?mode=ro"
    )
  })

  // A root's path is the user's to choose, and SQLite reads a "file:" name as a URI. So the database
  // must be the file the path names, and nothing else may appear beside it.
  test.each(["plain", "a?b", "a#b", "a%41b", "a b"])("the database is the file its path names: %s", async (name) => {
    const parent = tempDir()
    const dir = join(parent, name)
    fs.mkdirSync(dir, { mode: 0o700 })
    const path = join(dir, "local-base.db")
    const st = await open(path)
    await run(st.setSetting("dsn-test", "here"))
    // With the store still open its -shm is there, so a read-only open reads the file itself.
    expect(fs.existsSync(path + "-shm")).toBe(true)
    const live = await openReadOnly(path)
    expect(live.stage).toBe("")
    expect(await run(live.setting("dsn-test"))).toBe("here")
    await close(live)
    await close(st)
    expect(fs.readdirSync(parent)).toEqual([name])
    expect(fs.statSync(path).size).toBeGreaterThan(0)
    const ro = await openReadOnly(path)
    expect(await run(ro.setting("dsn-test"))).toBe("here")
    await close(ro)
    expect(fs.readdirSync(parent)).toEqual([name])
  })
})

describe("the pending restart", () => {
  // The fingerprint is sha256 of JSON.stringify of the six static values.
  test("the fingerprint covers the settings a restart applies", () => {
    const c = {
      ...Store.emptyConfig(),
      gatewayHost: "127.0.0.1",
      gatewayPort: 2273,
      systemReserve: { percent: 12.5, minimumGb: 8 },
      acceleratorReserve: { percent: 10, minimumGb: 0.25 }
    }
    expect(Store.staticFingerprint(c)).toBe("b956d4b9fdadc6e07f4f5fec43eff07cd4ca4ea5a6e8d9acc07a2ad989976f64")
  })

  test("its lifecycle", async () => {
    const st = await open(newPath())
    const pending = () => run(st.restartPending())
    const cfg = { ...config(), ctxSize: 4096, systemReserve: { percent: 15, minimumGb: 8 } }
    // The first save has nothing to compare with: a restart is pending.
    await run(st.saveConfigMarking(cfg))
    expect(await pending()).toBe(true)
    // A gateway started with other settings does not clear it.
    const other = { ...cfg, gatewayPort: 2274 }
    await run(st.acknowledgeStatic(other))
    expect(await pending()).toBe(true)
    await run(st.acknowledgeStatic(cfg))
    expect(await pending()).toBe(false)
    // Hot changes leave it clear; a static change sets it again.
    await run(st.saveConfigMarking({ ...cfg, ctxSize: 8192 }))
    expect(await pending()).toBe(false)
    await run(st.saveConfigMarking(other))
    expect(await pending()).toBe(true)
    // A gateway that started with the old settings cannot clear it, and a re-mark after a failed
    // restart is skipped once settings moved on.
    await run(st.acknowledgeStatic(cfg))
    expect(await pending()).toBe(true)
    await run(st.acknowledgeStatic(other))
    await run(st.markRestartPendingUnlessChanged(cfg))
    expect(await pending()).toBe(false)
    await close(st)
  })
})

describe("the config", () => {
  // The configuration and the default-model setting are saved together or not at all.
  test("a save is all or nothing", async () => {
    const st = await open(newPath())
    const cfg = config()
    await run(st.saveConfig(cfg))
    await run(st.sql`DROP TABLE settings`)
    await runFailure(st.saveConfig({ ...cfg, port: 18001 }))
    expect(await run(st.sql`SELECT port FROM config`)).toEqual([{ port: 18000 }])
    await close(st)
  })

  // Settings written with the configuration go in order, in the same transaction.
  test("saveConfigMarking writes settings in the same transaction", async () => {
    const st = await open(newPath())
    const cfg = config()
    await run(st.saveConfigMarking(cfg, { key: "a", value: "1" }, { key: "b", value: "2" }))
    expect(await run(st.setting("a"))).toBe("1")
    expect(await run(st.setting("b"))).toBe("2")
    await run(st.sql`CREATE TRIGGER refuse_c BEFORE INSERT ON settings WHEN NEW.key = 'c'
		BEGIN SELECT RAISE(ABORT, 'refused'); END`)
    const pending = async () =>
      (
        await run(st.sql<{ p: string }>`SELECT pending_static_config AS p FROM config_activation WHERE id = 'default'`)
      )[0]?.p ?? ""
    let markBefore = await pending()
    // The mark is real: the same listener change, saved without a refused setting, moves it.
    await run(st.saveConfigMarking({ ...cfg, gatewayPort: 2275 }))
    expect(await pending()).not.toBe(markBefore)
    await run(st.saveConfigMarking(cfg)) // back to where it was
    markBefore = await pending()
    await runFailure(
      st.saveConfigMarking({ ...cfg, gatewayPort: 2274 }, { key: "a", value: "9" }, { key: "c", value: "3" })
    )
    expect((await run(st.loadConfig())).gatewayPort).toBe(2273)
    expect(await run(st.setting("a"))).toBe("1")
    expect(await pending()).toBe(markBefore)
    await close(st)
  })

  test("a round trip keeps every field, and the default list follows the selection", async () => {
    const st = await open(newPath())
    expect(await run(st.hasConfig())).toBe(false)
    expect((await runFailure(st.loadConfig())).message).toBe("LocalBase is not configured; run `local-base configure`")
    const cfg: Store.Config = {
      ...config(),
      selected: { llm: ["a", "b", "c"], tts: ["t"] },
      active: { llm: "a", tts: "t" },
      allowExperimental: true,
      installMissingModels: true,
      hfToken: "hf_x",
      otelEndpoint: "http://o",
      otelHeaders: "k=v",
      otelSampleRatio: 50,
      defaultLlms: ["b", "gone", "a"]
    }
    await run(st.saveConfig(cfg))
    expect(await run(st.hasConfig())).toBe(true)
    const got = await run(st.loadConfig())
    expect(got).toEqual({
      ...cfg,
      selected: { llm: ["a", "b", "c"], stt: [], tts: ["t"], image: [], video: [] },
      active: { llm: "a", stt: "", tts: "t", image: "", video: "" },
      defaultLlms: ["b", "a"]
    })
    expect(Store.defaultLlmList(got)).toEqual(["b", "a"])
    await run(st.saveConfig({ ...cfg, defaultLlms: ["a"] }))
    const alone = await run(st.loadConfig())
    expect(alone.defaultLlms).toBeUndefined()
    expect(Store.defaultLlmList(alone)).toEqual(["a"])
    const copy = Store.cloneConfig(got)
    copy.selected["llm"]?.push("z")
    expect(got.selected["llm"]).toEqual(["a", "b", "c"])
    await close(st)
  })

  test.each([
    ["gateway_port = 'abc'", "gateway_port"],
    ["ctx_size = 1.5", "ctx_size"],
    ["allow_experimental = 2", "allow_experimental"],
    ["install_missing_models = 'yes'", "install_missing_models"],
    ["memory_system_reserve_percent = 'x'", "memory_system_reserve_percent"],
    [`selected_tts_models = '["a", null]'`, "selected_tts_models"]
  ])("a damaged row fails to load: %s", async (set, column) => {
    const st = await open(newPath())
    await run(st.saveConfig(config()))
    await run(st.sql.unsafe(`UPDATE config SET ${set}`))
    expect((await runFailure(st.loadConfig())).message).toContain(column)
    await close(st)
  })
})

describe("keys", () => {
  test("a key is resolved by its own row alone", async () => {
    const st = await open(newPath())
    const good = await run(st.createAPIKey("good", ["inference:chat"]))
    const bad = await run(st.createAPIKey("bad", ["inference:chat"]))
    await run(st.sql`UPDATE api_keys SET scopes = 'not json' WHERE id = ${bad.key.id}`)
    expect((await run(st.resolveAPIKey(good.raw)))?.id).toBe(good.key.id)
    await runFailure(st.resolveAPIKey(bad.raw))
    expect(await run(st.resolveAPIKey("lb_" + "A".repeat(32)))).toBeUndefined()
    await close(st)
  })

  test("create, rotate, revoke, rescope and delete", async () => {
    const st = await open(newPath())
    const { key, raw } = await run(st.createAPIKey("k", ["models:read"]))
    expect(raw).toMatch(/^lb_[A-Za-z0-9_-]{32}$/)
    expect(key.prefix).toBe(raw.slice(3, 11))
    expect(key.keyHash).toBe(Store.hashKey(raw))
    expect(key.id).toMatch(/^key_[0-9a-f-]{36}$/)
    expect((await runFailure(st.createAPIKey(" ", []))).message).toBe("API key name must not be empty")
    expect((await runFailure(st.createAPIKeyExpiring("k", [], -1))).message).toBe(
      "API key expiry must be a positive whole number of days."
    )
    const expiring = await run(st.createAPIKeyExpiring("e", [], 2))
    expect(Store.keyActive(expiring.key)).toBe(true)
    expect(Store.keyActive(expiring.key, Date.now() + 3 * 86_400_000)).toBe(false)
    expect((await run(st.resolveAPIKey(raw)))?.id).toBe(key.id)
    const rotated = await run(st.rotateAPIKey(key.id))
    expect(await run(st.resolveAPIKey(raw))).toBeUndefined()
    expect((await run(st.resolveAPIKey(rotated.raw)))?.id).toBe(key.id)
    expect((await run(st.setAPIKeyScopes(key.id, ["a", "b"]))).scopes).toEqual(["a", "b"])
    expect((await run(st.resolveAPIKey(rotated.raw)))?.scopes).toEqual(["a", "b"])
    expect((await run(st.apiKeyById(key.id))).scopes).toEqual(["a", "b"])
    const revoked = await run(st.revokeAPIKey(key.id))
    expect(revoked.revokedAt).toBeDefined()
    expect(await run(st.resolveAPIKey(rotated.raw))).toBeUndefined()
    await run(st.deleteAPIKey(key.id))
    const missing = await runFailure(st.apiKeyById(key.id))
    expect(missing.message).toBe(`API key not found: ${key.id}`)
    expect((await run(st.listAPIKeys())).map((k) => k.name)).toEqual(["e"])
    await close(st)
  })

  test("scopes that aren't a list of strings are refused", async () => {
    const st = await open(newPath())
    const { key } = await run(st.createAPIKey("k", ["a"]))
    await run(st.sql`UPDATE api_keys SET scopes = '["a", null]' WHERE id = ${key.id}`)
    expect((await runFailure(st.apiKeyById(key.id))).message).toContain("invalid scopes")
    await close(st)
  })
})

describe("records", () => {
  test("voices are counted and listed", async () => {
    const st = await open(newPath())
    for (const [i, id] of ["", "a", "b"].entries()) {
      if (id !== "") {
        await run(st.sql`INSERT INTO tts_custom_voices (id, name, name_key, sha256, size_bytes, duration_ms, created_at, created_by, consent_statement, consent_attested_at)
				VALUES (${"voice_" + id}, ${"Name " + id}, ${"name " + id}, ${id.repeat(64)}, 1, 1, 't', 'cli', 'I consent.', 't')`)
      }
      expect(await run(st.countVoices())).toBe(i)
    }
    expect((await run(st.voices())).length).toBe(await run(st.countVoices()))
    await close(st)
  })

  test("a placement persists, per device, and resets", async () => {
    const path = newPath()
    let st = await open(path)
    expect(await run(st.placement("m", "dev"))).toBeUndefined()
    await run(st.setPlacement("m", "dev", { mode: "custom", cpuMoeLayers: 4 }))
    await close(st)
    // Reopening applies the schema again (idempotent) and keeps the row.
    st = await open(path)
    const p = await run(st.placement("m", "dev"))
    expect([p?.mode, p?.cpuMoeLayers, p?.gpuLayers]).toEqual(["custom", 4, undefined])
    expect(await run(st.placement("m", "other-device"))).toBeUndefined()
    expect(await run(st.resetPlacement("m", "dev"))).toBe(true)
    expect(await run(st.placement("m", "dev"))).toBeUndefined()
    await close(st)
  })

  test("capabilities, peaks and imported models", async () => {
    const st = await open(newPath())
    expect(await run(st.runtimeCapabilitiesFor("m", "s"))).toBeUndefined()
    await run(
      st.recordRuntimeCapabilities({
        modelId: "m",
        artifactSha256: "s",
        capabilities: { z: true, a: false },
        inputModalities: ["text", "image"],
        buildInfo: "b1"
      })
    )
    const caps = await run(st.runtimeCapabilitiesFor("m", "s"))
    expect(caps?.capabilities).toEqual({ a: false, z: true })
    expect(caps?.inputModalities).toEqual(["text", "image"])
    expect((await run(st.sql<{ c: string }>`SELECT capabilities AS c FROM model_runtime_capabilities`))[0]?.c).toBe(
      '{"a":false,"z":true}'
    )
    await run(
      st.recordObservedPeak({ modelId: "m", artifactSha256: "s", launchShape: "x", peakBytes: 10, method: "footprint" })
    )
    await run(
      st.recordObservedPeak({ modelId: "m", artifactSha256: "s", launchShape: "x", peakBytes: 5, method: "vmhwm" })
    )
    const peaks = await run(st.observedPeaks("m", "s"))
    expect(peaks.map((p) => [p.peakBytes, p.method])).toEqual([[10, "footprint"]])
    expect(await run(st.forgetObservedPeaks("m"))).toBe(1)
    await run(st.saveImportedModel("i", '{"id":"i"}'))
    await run(st.setBackendChoice("i", "d", "b", ""))
    expect((await run(st.importedModels())).map((m) => m.id)).toEqual(["i"])
    expect((await run(st.importedModelById("i")))?.definition).toBe('{"id":"i"}')
    expect(await run(st.deleteImportedModel("i"))).toBe(true)
    expect(await run(st.backendChoice("i", "d"))).toBeUndefined()
    expect(await run(st.importedModelById("i"))).toBeUndefined()
    await close(st)
  })
})

describe("import opt-ins", () => {
  // The opt-in is off unless it says on: no value, an old value or a typo keeps it off.
  test("the private-address opt-in", async () => {
    const st = await open(newPath())
    expect(await run(st.privateImportsAllowed())).toBe(false)
    for (const [value, want] of [
      ["on", true],
      ["off", false],
      ["", false],
      ["true", false],
      ["ON", false]
    ] as const) {
      await run(st.setSetting(Store.PRIVATE_IMPORTS_KEY, value))
      expect([value, await run(st.privateImportsAllowed())]).toEqual([value, want])
    }
    await close(st)
  })

  // The two opt-ins are separate: allowing a LAN mirror does not allow reading files.
  test("the two are separate", async () => {
    const st = await open(newPath())
    await run(st.setSetting(Store.PRIVATE_IMPORTS_KEY, "on"))
    expect(await run(st.localPathImportsAllowed())).toBe(false)
    await run(st.setSetting(Store.PRIVATE_IMPORTS_KEY, "off"))
    await run(st.setSetting(Store.LOCAL_PATH_IMPORTS_KEY, "on"))
    expect(await run(st.privateImportsAllowed())).toBe(false)
    expect(await run(st.localPathImportsAllowed())).toBe(true)
    await close(st)
  })

  test("a whole-number setting is positive or unset", async () => {
    const st = await open(newPath())
    for (const [value, want] of [
      ["4", 4],
      ["+4", 4],
      ["0", undefined],
      ["-1", undefined],
      ["x", undefined],
      ["1.5", undefined]
    ] as const) {
      await run(st.setSetting(Store.MAX_CONNECTIONS_KEY, value))
      expect([value, await run(st.settingInt(Store.MAX_CONNECTIONS_KEY))]).toEqual([value, want])
    }
    expect(await run(st.settingInt("unset"))).toBeUndefined()
    await close(st)
  })
})

describe("one connection", () => {
  // The store has one connection; a transaction holds it, and others queue for it and get it.
  test("work queued behind a transaction runs once it ends", async () => {
    const st = await open(newPath())
    const order: Array<string> = []
    await run(
      Effect.gen(function* () {
        const tx = yield* Effect.forkChild(
          st.sql.withTransaction(
            Effect.gen(function* () {
              yield* st.setSetting("x", "1")
              yield* Effect.sleep("20 millis")
              order.push("transaction")
            })
          )
        )
        yield* Effect.sleep("5 millis")
        yield* st.setSetting("y", "2")
        order.push("after")
        yield* Fiber.join(tx)
      })
    )
    expect(order).toEqual(["transaction", "after"])
    await close(st)
  })

  // Every store site in TRANSACTION_SITES runs to its end on the store's one connection.
  test("every store transaction needs only the one connection", async () => {
    const st = await open(newPath())
    const cfg = config()
    const steps: Record<string, Effect.Effect<unknown, unknown>> = {
      "store.saveConfig": st.saveConfig(cfg),
      "store.saveConfigMarking": st.saveConfigMarking(cfg),
      "store.markRestartPendingUnlessChanged": st.markRestartPendingUnlessChanged(cfg),
      "store.acknowledgeStatic": st.acknowledgeStatic(cfg)
    }
    for (const [site, step] of Object.entries(steps)) {
      expect([
        site,
        Option.getOrUndefined(await run(Effect.timeoutOption(Effect.as(step, "done"), "10 seconds")))
      ]).toEqual([site, "done"])
    }
    await close(st)
  })

  // A write under way at shutdown still commits.
  test("closing waits for a transaction under way", async () => {
    const path = newPath()
    const st = await open(path)
    await run(
      Effect.gen(function* () {
        const tx = yield* Effect.forkChild(
          st.sql.withTransaction(
            Effect.gen(function* () {
              yield* st.setSetting("x", "1")
              yield* Effect.sleep("20 millis")
              yield* st.setSetting("y", "2")
            })
          )
        )
        yield* Effect.sleep("5 millis")
        yield* st.close
        yield* Fiber.join(tx)
      })
    )
    const again = await open(path)
    expect([await run(again.setting("x")), await run(again.setting("y"))]).toEqual(["1", "2"])
    await close(again)
  })

  // A read error carries the driver's message, not a generic one.
  test("a read error says what SQLite said", async () => {
    const st = await open(newPath())
    const cause = await runFailure(st.sql`SELECT * FROM no_such_table`)
    const e = new Store.ReadError({ step: "reading peaks", cause, kind: Store.READ_PEAKS })
    expect(e.message).toBe("reading peaks: no such table: no_such_table")
    await close(st)
  })
})
