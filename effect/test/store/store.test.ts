// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/store: store_test.go, dsn_test.go, activation_test.go, voices_test.go, keys_resolve_test.go,
 * schema_guard_test.go, goschema_test.go, imports_optin_test.go, placement_test.go, saveconfig_test.go,
 * one_connection_test.go (the store's sites), pool_test.go (as one connection).
 */
import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Option } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import { REPO } from "../fixture.ts"
import * as Store from "../../src/store/store.ts"
import { MIGRATION_FILES } from "../../src/store/migrations.ts"
import { cleanUpAfterAll, close, newPath, open, openReadOnly, run, runFailure, tempDir } from "./helpers.ts"

cleanUpAfterAll()

const MIGRATIONS = join(REPO, "internal/store/migrations")

/**
 * The migrations are the 0.1.0 set, byte for byte. A rollback to 0.1.0 is a binary swap only because
 * its drizzle migrator finds the same rows in __drizzle_migrations, so no file here may change and
 * none may be added until a release drops the 0.1.0 rollback.
 */
const V010_MIGRATIONS: Record<string, string> = {
  "0000_useful_maggott.sql": "1b9cd0e857fa7e10d47f6e8d53ef1913f50f17d95f06920add403be9190d5479",
  "0001_video_runtime.sql": "5d6ae6326c57ecd5afadc548dc2bcab8c7a78b31749ef0444a664be4a15ccb43",
  "0002_api_key_scopes.sql": "0bdbc766565e9f4fcf1fd8d4422d8599461af98ea030712bc7cdb1616169bc0a",
  "0003_declarative_configuration.sql": "aa59c8516244e4e8fed7e891da5ec8fa0046a4e48dfcca0c9a921b39e6ecb06a",
  "0004_sturdy_dark_phoenix.sql": "2d0d38623aedf936e41085e62d2ae88d01dea74c13915e2e6485e0133907aeb2",
  "0005_bent_spencer_smythe.sql": "e3dc135ab67f43b673af58cdc81dc351e5d6dbad2c7444028cafaa9bf781a407",
  "0006_curvy_vivisector.sql": "c0e22049ba657b7c196fd71b18b871fe45c238dacca512d367cda201e2a15223",
  "0007_romantic_puff_adder.sql": "33d251437d55f4005f795ffa5aedf2b264b97551dee6675a22fa11d41ed5098a",
  "0008_majestic_spirit.sql": "0de823902472120a045d636287b3f62e10d74d1ff85ee261c0eccbab15ae219e",
  "0009_third_whizzer.sql": "823255d7df01829e8fb12a0715cce7b14d6c2ccc7c4a88327c010962b8bbea84",
  "0010_wooden_gamma_corps.sql": "e928d750e8f45be6d867f4edbe59ae112325b523322e47473aadce731fba9fe4",
  "0011_same_miss_america.sql": "136459c7b1738b137ae45d3bd400ee335c086d59919c786f7a4c08924cb6cfd0",
  "0012_model_runtime_capabilities.sql": "7ab5da88c6ba40abcde7dd1c4effaabacf814db102e10400c16b81da546c6279",
  "0013_model_observed_memory.sql": "ecd20c9f664c5eadc66f13e619a215e44b0b533b7f12a1b97a27515129e089dd",
  "0014_tts_custom_voices.sql": "8a10774c6adfe82e38034da3b5c8bd39ca2c2601bc2de9ec7041707f908878ef",
  "meta/_journal.json": "3f823b76105ca91fcadf466e5b7730f0962b0b8833fb8aa65386ffab56ff57f1"
}

const sha256 = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex")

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

describe("migrations", () => {
  test("what the build embeds is exactly the pinned 0.1.0 set", () => {
    const embedded = Object.entries(MIGRATION_FILES)
    expect(embedded.length).toBe(Object.keys(V010_MIGRATIONS).length - 1)
    for (const [tag, text] of embedded) {
      expect({ tag, hash: sha256(text) }).toEqual({
        tag,
        hash: V010_MIGRATIONS[`${tag}.sql`] ?? "not a 0.1.0 migration"
      })
    }
    // And on disk, which the embedded journal is read from: no file changed, none added, none missing.
    const onDisk = [
      ...fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")),
      "meta/_journal.json" // Go embeds migrations/*.sql and meta/_journal.json
    ].sort()
    expect(onDisk).toEqual(Object.keys(V010_MIGRATIONS).sort())
    for (const name of onDisk)
      expect([name, sha256(fs.readFileSync(join(MIGRATIONS, name)))]).toEqual([name, V010_MIGRATIONS[name] ?? ""])
  })

  test("a fresh database's journal is drizzle's, and reopening is a no-op", async () => {
    const path = newPath()
    const st = await open(path)
    const migrations = Store.loadMigrations()
    const rows = await run(
      st.sql<{
        hash: string
        created_at: number
      }>`SELECT hash, created_at FROM "__drizzle_migrations" ORDER BY created_at`
    )
    expect(rows.map((r) => [r.hash, Number(r.created_at)])).toEqual(migrations.map((m) => [m.hash, m.createdAt]))
    await close(st)
    await close(await open(path))
  })

  // LOCALBASE_TEST_TS_DB points at a database created by the TS binary (a copy, never the live file).
  test.skipIf(process.env["LOCALBASE_TEST_TS_DB"] === undefined)(
    "opens a TypeScript database without migrating",
    async () => {
      const dst = newPath()
      const backup = Bun.spawnSync(["sqlite3", process.env["LOCALBASE_TEST_TS_DB"] ?? "", `.backup ${dst}`])
      expect(backup.exitCode).toBe(0)
      const count = () =>
        Bun.spawnSync([
          "sqlite3",
          dst,
          "select count(*) || ':' || max(created_at) from __drizzle_migrations"
        ]).stdout.toString()
      const before = count()
      const st = await open(dst)
      expect(count()).toBe(before)
      const cfg = await run(st.loadConfig())
      expect(cfg.active["llm"]).not.toBe("")
      await run(st.listAPIKeys())
      await close(st)
    }
  )

  test("a newer extension schema is refused rather than misread; backend choices persist", async () => {
    const path = newPath()
    let st = await open(path)
    expect(await run(st.backendChoice("m", "dev-a"))).toBeUndefined()
    await run(st.setBackendChoice("m", "dev-a", "llama.cpp-cpu", ""))
    await run(st.setBackendChoice("m", "dev-b", "llama.cpp-vulkan", "q4"))
    await close(st)
    st = await open(path) // restart
    const a = await run(st.backendChoice("m", "dev-a"))
    const b = await run(st.backendChoice("m", "dev-b"))
    expect(a?.backendId).toBe("llama.cpp-cpu")
    expect(a?.variantId).toBe("")
    expect(b?.variantId).toBe("q4")
    expect(await run(st.resetBackendChoice("m", "dev-a"))).toBe(true)
    expect(await run(st.backendChoice("m", "dev-a"))).toBeUndefined()
    expect(await run(st.backendChoice("m", "dev-b"))).toBeDefined()
    await run(st.sql`UPDATE go_schema SET version = 99`)
    await close(st)
    const refused = await runFailure(Store.open(path))
    expect(refused.message).toBe("database extension schema 99 is newer than this build (1)")
  })

  test("the Go schema version stays 1, for rollback", async () => {
    expect(Store.LOCAL_SCHEMA_VERSION).toBe(1)
    const st = await open(newPath())
    expect(await run(st.sql`SELECT version FROM go_schema WHERE id = 1`)).toEqual([{ version: 1 }])
    await close(st)
  })

  test("no definition holds a comment or whitespace inside quotes", async () => {
    for (let level = 0; level <= Store.migrationCount(); level++) {
      const shape = await run(Store.expectedShape(level))
      for (const [key, d] of shape.definitions) {
        expect([level, key, d.sql.includes("--") || d.sql.includes("/*")]).toEqual([level, key, false])
        let quote = ""
        for (const r of d.sql) {
          if (quote === "" && (r === "'" || r === '"' || r === "`" || r === "[")) quote = r === "[" ? "]" : r
          else if (quote !== "" && r === quote) quote = ""
          else if (quote !== "" && /[ \t\n\f\r]/.test(r))
            throw new Error(`level ${level}: ${key} holds whitespace inside quotes`)
        }
      }
    }
  })

  test("a database's own shape is what this build expects, and a change shows", async () => {
    const st = await open(newPath())
    const expected = await run(Store.expectedShape(Store.migrationCount()))
    expect(Store.unexpected(await run(Store.readShape(st.sql)), expected)).toEqual([])
    await run(st.sql`CREATE TABLE extra (x)`)
    await run(st.sql`CREATE VIEW v AS SELECT 1`)
    await run(st.sql`DROP TABLE go_settings`)
    expect(Store.unexpected(await run(Store.readShape(st.sql)), expected)).toEqual([
      "a table this version does not make: extra",
      "a view: v"
    ])
    expect(Store.goTables()).toContain("go_settings")
    await close(st)
  })
})

describe("the path", () => {
  test("DSN escapes the path as Go's url.URL does", () => {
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
  // The fingerprint is TS's: sha256 of JSON.stringify of the six static values.
  test("the fingerprint matches TypeScript's", () => {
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
    await run(st.sql`DROP TABLE go_settings`)
    await runFailure(st.saveConfig({ ...cfg, port: 18001 }))
    expect((await run(st.loadConfig())).port).toBe(18000)
    await close(st)
  })

  // Settings written with the configuration go in order, in the same transaction.
  test("saveConfigMarking writes settings in the same transaction", async () => {
    const st = await open(newPath())
    const cfg = config()
    await run(st.saveConfigMarking(cfg, { key: "a", value: "1" }, { key: "b", value: "2" }))
    expect(await run(st.setting("a"))).toBe("1")
    expect(await run(st.setting("b"))).toBe("2")
    await run(st.sql`CREATE TRIGGER refuse_c BEFORE INSERT ON go_settings WHEN NEW.key = 'c'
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

  // Go's row.Scan refuses a value its field can't hold; a damaged row fails rather than loading zeros.
  test("a damaged row fails as Go's Scan does", async () => {
    const st = await open(newPath())
    await run(st.saveConfig(config()))
    const damaged: Array<[string, string]> = [
      ["gateway_port = 'abc'", 'name "gateway_port"'],
      ["ctx_size = 1.5", 'name "ctx_size"'],
      ["allow_experimental = 2", 'name "allow_experimental"'],
      ["install_missing_models = 'yes'", 'name "install_missing_models"'],
      ["memory_system_reserve_percent = 'x'", 'name "memory_system_reserve_percent"']
    ]
    for (const [set, named] of damaged) {
      await run(st.sql.unsafe(`UPDATE config SET ${set}`))
      expect([set, (await runFailure(st.loadConfig())).message]).toEqual([set, expect.stringContaining(named)])
      await run(st.saveConfig(config()))
    }
    // What Go's Scan takes: integer text, and ParseBool's words.
    await run(st.sql`UPDATE config SET allow_experimental = 'true', install_missing_models = 'F'`)
    const got = await run(st.loadConfig())
    expect([got.allowExperimental, got.installMissingModels]).toEqual([true, false])
    await close(st)
  })

  // json.Unmarshal into []string reads a null element as "".
  test("a null id in a list is an empty one", async () => {
    const st = await open(newPath())
    await run(st.saveConfig(config()))
    await run(st.sql`UPDATE config SET selected_tts_models = '["a", null]'`)
    expect((await run(st.loadConfig())).selected["tts"]).toEqual(["a", ""])
    await close(st)
  })
})

describe("keys", () => {
  // A key is found by its own row. Another key's row that can't be read doesn't stop it working; its
  // own row that can't be read still does.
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

  // json.Unmarshal into []string reads a null scope as "", so the key still lists and resolves.
  test("a null scope is an empty one", async () => {
    const st = await open(newPath())
    const { key, raw } = await run(st.createAPIKey("k", ["a"]))
    await run(st.sql`UPDATE api_keys SET scopes = '["a", null]' WHERE id = ${key.id}`)
    expect((await run(st.apiKeyById(key.id))).scopes).toEqual(["a", ""])
    expect((await run(st.resolveAPIKey(raw)))?.scopes).toEqual(["a", ""])
    expect((await run(st.listAPIKeys())).map((k) => k.scopes)).toEqual([["a", ""]])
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
  // The store has one connection; a transaction holds it, and others queue for it and get it. Go's
  // pool of sixteen is TestThePoolIsBounded; here nothing can ask for a second.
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
      "store.SaveConfig": st.saveConfig(cfg),
      "store.SaveConfigMarking": st.saveConfigMarking(cfg),
      "store.MarkRestartPendingUnlessChanged": st.markRestartPendingUnlessChanged(cfg),
      "store.AcknowledgeStatic": st.acknowledgeStatic(cfg)
    }
    for (const [site, step] of Object.entries(steps)) {
      expect([
        site,
        Option.getOrUndefined(await run(Effect.timeoutOption(Effect.as(step, "done"), "10 seconds")))
      ]).toEqual([site, "done"])
    }
    const driven = new Set(["store.migrate", ...Object.keys(steps)])
    for (const site of Object.keys(Store.TRANSACTION_SITES).filter((s) => s.startsWith("store."))) {
      expect([site, driven.has(site)]).toEqual([site, true])
    }
    await close(st)
  })

  // Go's DB.Close lets a connection a Tx holds finish: a write under way at shutdown still commits.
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

  // Go's ReadError.Error() carries the driver's message, not a generic one.
  test("a read error says what SQLite said", async () => {
    const st = await open(newPath())
    const cause = await runFailure(st.sql`SELECT * FROM no_such_table`)
    const e = new Store.ReadError({ step: "reading peaks", cause, kind: Store.READ_PEAKS })
    expect(e.message).toBe("reading peaks: no such table: no_such_table")
    await close(st)
  })
})
