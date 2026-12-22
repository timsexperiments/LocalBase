// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Shared by the backup tests: a planted root, backups of it, and crafted files. */
import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import { ConfigProvider, Effect, Result } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import * as backup from "../../src/backup/backup.ts"
import { stage } from "../../src/backup/backup.ts"
import type { File, Manifest } from "../../src/backup/manifest.ts"
import { decodeManifest, marshalManifest } from "../../src/backup/manifest.ts"
import type { Options } from "../../src/backup/options.ts"
import { withReadOnly } from "../../src/backup/db.ts"
import type { Report } from "../../src/backup/report.ts"
import { pack as packTar, readAll, type TarHeader, TYPE_REG } from "../../src/backup/tar.ts"
import { loadRoot } from "../../src/catalog/feed.ts"
import { defaultConfig } from "../../src/conf/conf.ts"
import { init, open as openRoot, type Root } from "../../src/root/root.ts"
import { MARKER_NAME } from "../../src/root/files.ts"
import * as Store from "../../src/store/store.ts"
import * as voices from "../../src/voices/voices.ts"
import { resetEnv, tempDir, testEnv } from "../root/helpers.ts"
import { readLine } from "./lines.ts"

export { cleanUpAfterAll, resetEnv, tempDir, testEnv } from "../root/helpers.ts"

// Every directory the effects read from the environment is temporary: the cache a private copy goes in too.
resetEnv({ XDG_CACHE_HOME: tempDir(), TMPDIR: tempDir() })

export const SECRET_HF = "hf_PLANTED_TOKEN_0001"
const SECRET_OTLP = "x-planted=planted-otlp-0000"
export const SECRET_OIDC = "PLANTED_OIDC_0000"
const SECRET_SMTP = "PLANTED_SMTP_0004"
export const SECRET_HEADER = "PLANTED_HEADER_0005"
/** The id of the key every planted root has. */
export const KEPT_KEY = "key_kept"
export const VOICE_ID = "voice-0123456789ab"
export const ALL_SECRETS = [SECRET_HF, "planted-otlp-0000", SECRET_OIDC, SECRET_SMTP, SECRET_HEADER]

const provided = <A, E>(e: Effect.Effect<A, E>) =>
  e.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...testEnv } }))))

/** Runs an effect with the test's environment: its success, or its failure as a value. */
export const result = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(Effect.result(provided(e)))

export const ok = async <A, E>(e: Effect.Effect<A, E>): Promise<A> => {
  const r = await result(e)
  if (r._tag === "Failure") throw new Error(`failed: ${String(r.failure)}`, { cause: r.failure })
  return r.success
}

export const fail = async <A, E>(e: Effect.Effect<A, E>): Promise<E> => {
  const r = await result(e)
  if (r._tag === "Success") throw new Error("succeeded")
  return r.failure
}

/** The message of whatever failed. */
export const text = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export const write = (path: string, body: string | Uint8Array) => {
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  fs.writeFileSync(path, body, { mode: 0o600 })
}

/** Runs statements on a database file directly. */
const execOn = (path: string, ...statements: ReadonlyArray<string>) => {
  // macOS's SQLite, which Bun uses there, is built defensive: sqlite_master can't be written, and Bun can't
  // turn that off. The sqlite3 shell can, so a test that rewrites a definition goes through it.
  const shell = Bun.which("sqlite3")
  if (statements.some((s) => s.includes("writable_schema")) && shell !== null) {
    const script = ".bail on\n.dbconfig defensive off\n" + statements.map((s) => s + ";\n").join("")
    const out = Bun.spawnSync([shell, path], { stdin: new TextEncoder().encode(script), stdout: "ignore" })
    if (out.exitCode !== 0) throw new Error(`sqlite3: ${out.stderr.toString()}`)
    return
  }
  const db = new Database(path)
  try {
    for (const s of statements) db.run(s)
  } finally {
    db.close()
  }
}

/** Opens a root's store for the length of f. */
export const withStore = <A, E>(path: string, f: (st: Store.Store) => Effect.Effect<A, E>) =>
  ok(Effect.acquireUseRelease(Store.open(path), f, (st) => Effect.ignore(st.close)))

/**
 * A root the way a person would have one: settings, a key, a backend, a catalog entry, a voice, sign-in,
 * email, credentials, and things that must never travel.
 */
export const plantRoot = async (parent: string): Promise<{ r: Root; secret: string }> => {
  const r = await ok(init(join(parent, "root")))
  const cat = await ok(loadRoot(r.dir))
  const secret = await withStore(r.db, (st) =>
    Effect.gen(function* () {
      const cfg = defaultConfig(r.dir, 64, cat)
      cfg.hfToken = SECRET_HF
      cfg.otelHeaders = SECRET_OTLP
      cfg.otelEndpoint = "https://otel.example.com"
      cfg.gatewayHost = "0.0.0.0"
      cfg.gatewayPort = 28300
      cfg.llmPort = 28301
      cfg.sttPort = 28302
      cfg.llmHost = "0.0.0.0"
      cfg.sttHost = "0.0.0.0"
      yield* st.saveConfig(cfg)
      const { key, raw } = yield* st.createAPIKey("kept", ["inference:chat"])
      yield* st.sql.unsafe("UPDATE api_keys SET id = ? WHERE id = ?", [KEPT_KEY, key.id])
      for (const stmt of [
        `INSERT INTO auth_users (id, status, created_at, updated_at) VALUES ('user-1', 'active', 'x', 'x')`,
        `INSERT INTO local_sessions (id, token_hash, created_at, last_seen_at, idle_expires_at, absolute_expires_at) VALUES ('s', 'PLANTED_SESSION', 1, 1, 1, 1)`,
        `INSERT INTO local_login_links (token_hash, created_at, expires_at) VALUES ('PLANTED_LINK', 1, 1)`,
        `INSERT INTO settings (key, value, updated_at) VALUES ('update.latest', 'PLANTED_UPDATE', 'x')`,
        `INSERT INTO model_observed_memory (model_id, artifact_sha256, launch_shape, peak_bytes, method, observed_at) VALUES ('m', 'PLANTED_MEASURE', 's', 1, 'm', 'x')`
      ]) {
        yield* Effect.ignore(st.sql.unsafe(stmt))
      }
      const clip = new TextEncoder().encode("RIFF a planted voice recording")
      const sum = createHash("sha256").update(clip).digest("hex")
      yield* st.sql.unsafe(
        `INSERT INTO tts_custom_voices (id, name, name_key, sha256, size_bytes, duration_ms, created_at, created_by, consent_statement, consent_attested_at)
		VALUES (?, 'Mine', 'mine', ?, ?, 1000, 'x', 'x', 'x', 'x')`,
        [VOICE_ID, sum, clip.length]
      )
      write(voices.path(r.dir, VOICE_ID) ?? "", clip)
      return raw
    })
  )
  write(
    join(r.dir, "ui-access.json"),
    `{"provider":{"kind":"direct","registrations":[
		{"kind":"oidc","id":"google","name":"Google","issuer":"https://accounts.example.com","clientId":"cid","clientAuthentication":{"kind":"client-secret-basic","clientSecret":"${SECRET_OIDC}"}},
		{"kind":"oidc","id":"public","name":"Public","issuer":"https://public.example.com","clientId":"cid2","clientAuthentication":{"kind":"none"}}
	]},"origin":"https://localbase.example.com","permissions":["inference:chat"]}`
  )
  write(
    join(r.dir, "email-delivery.json"),
    `{"host":"smtp.example.com","port":587,"security":"starttls","authentication":{"kind":"password","username":"u","password":"${SECRET_SMTP}"},"from":"a@example.com"}`
  )
  write(
    join(r.dir, "credentials", "auth-profiles.json"),
    `{"profiles":[{"id":"vendor","origins":["https://vendor.example.com"],"headers":{"X-Api-Key":"${SECRET_HEADER}"}}]}`
  )
  write(
    join(r.dir, "backends.d", "custom.json"),
    `{"schema":"localbase.backend/v1","id":"custom","name":"Custom","engine":"fake-engine","adapter":"process-openai/v1","tasks":["chat"],"capabilities":[],"formats":["gguf"],"architectures":{"supported":["x"]},"platforms":[{"os":"darwin","arch":"arm64","accelerator":"cpu"}],"launch":{"command":"/bin/sh","args":["-c","run --port {port}"],"healthPath":"/health","memory":{"weightsFactor":1,"overheadGb":0,"assumption":"none"}}}`
  )
  write(
    join(r.dir, "catalog.d", "my-model.json"),
    JSON.stringify({
      modelId: "my-model",
      displayName: "Mine",
      kind: "llm",
      provider: "Me",
      family: "Mine",
      version: "1",
      size: "1",
      quant: "Q4_K_M",
      storageGb: 0.01,
      source: "https://huggingface.co/me/mine",
      repositoryRevision: "a".repeat(40),
      artifacts: [
        { sourcePath: "m.gguf", filename: "m.gguf", expectedSizeBytes: 10, sha256: "b".repeat(64), role: "primary" }
      ],
      inputModalities: ["text"],
      outputModalities: ["text"],
      contextWindowTokens: 4096,
      capabilities: ["text-generation"],
      commercialStatus: "open",
      catch: "Test.",
      notes: "Test."
    })
  )
  write(join(r.dir, "runs", "run_1.json"), `{"reply":"PLANTED_REPLY"}`)
  write(join(r.dir, "logs", "events.jsonl"), `{"PLANTED_LOG":1}` + "\n")
  write(join(r.dir, "models", "llm", "a.gguf"), "PLANTED_MODEL")
  write(join(r.dir, "runtime", "ui-csrf.key"), "PLANTED_CSRF")
  write(join(r.dir, "service", "manifest.json"), `{"token":"PLANTED_SERVICE"}`)
  return { r, secret }
}

export const NOW = new Date(1_800_000_000_000)

export const create = (r: Root, exclude: boolean, o: Options = {}) =>
  ok(
    backup.create({
      root: r,
      output: join(tempDir(), "b" + backup.EXTENSION),
      excludeSecrets: exclude,
      version: "9.9.9",
      now: NOW,
      opts: o
    })
  )

type Created = Awaited<ReturnType<typeof create>>

interface Fixture {
  readonly dir: string
  readonly secret: string
  res?: Created
}

let fixture: Fixture | undefined

// Each test file removes its temporary directories when it ends, so the fixture is planted again after that.
const planted = async (): Promise<Fixture> => {
  if (fixture === undefined || !fs.existsSync(fixture.dir)) {
    const { r, secret } = await plantRoot(tempDir())
    fixture = { dir: r.dir, secret }
  }
  return fixture
}

/** A copy of the fixture root under parent, with its key's secret. */
export const newRoot = async (parent: string = tempDir()): Promise<{ r: Root; secret: string }> => {
  const t = await planted()
  const { dir } = await ok(init(join(parent, "root")))
  // The marker names its own directory, so the copy keeps the one init wrote.
  fs.cpSync(t.dir, dir, { recursive: true, filter: (from) => from !== join(t.dir, MARKER_NAME) })
  await withStore(join(dir, "local-base.db"), (st) => st.sql.unsafe("UPDATE config SET root = ?", [dir]))
  return { r: await ok(openRoot(dir)), secret: t.secret }
}

/** The fixture root itself, for a test that only needs a backup of it. */
const plantedRoot = async (): Promise<{ r: Root; secret: string }> => {
  const t = await planted()
  return { r: await ok(openRoot(t.dir)), secret: t.secret }
}

/** One backup of the fixture root with its secrets, shared by the tests that only read it. */
const goodBackupResult = async (): Promise<Created> => {
  const t = await planted()
  if (t.res === undefined) t.res = await create((await newRoot(tempDir())).r, false)
  return t.res
}

export const goodBackup = async (): Promise<string> => (await goodBackupResult()).output

/** A copy of the fixture root, and the shared backup, which holds exactly what the copy does. */
export const backedUpRoot = async (parent: string = tempDir()) => ({
  ...(await newRoot(parent)),
  res: await goodBackupResult()
})

export interface Entry {
  header: TarHeader
  body: Uint8Array
}

export const read = async (path: string): Promise<Array<Entry>> =>
  (await readAll(path)).map((e) => ({ header: { ...e.header }, body: e.body }))

const pack = (path: string, entries: ReadonlyArray<Entry>) => packTar(path, entries)

export const manifestOf = (entries: ReadonlyArray<Entry>): Manifest => {
  return Result.getOrThrow(decodeManifest(entries[0]?.body ?? new Uint8Array()))
}

export const setManifest = (entries: Array<Entry>, m: Manifest) => {
  const first = entries[0]
  if (first === undefined) throw new Error("no manifest")
  first.body = new TextEncoder().encode(marshalManifest(m))
}

/** Makes a manifest match its entries again, as anyone crafting a file would. */
export const reseal = (entries: Array<Entry>) => {
  const m = manifestOf(entries)
  const files: Array<File> = []
  for (const e of entries.slice(1)) {
    if (e.header.typeflag !== TYPE_REG || !e.header.name.startsWith(backup.FILES_PREFIX)) continue
    files.push({
      path: e.header.name.slice(backup.FILES_PREFIX.length),
      size: e.body.length,
      sha256: createHash("sha256").update(e.body).digest("hex")
    })
  }
  setManifest(entries, { ...m, files })
}

/** Runs statements on the backup's database, and reseals it. */
export const editDB = (entries: Array<Entry>, ...statements: ReadonlyArray<string>) => {
  const p = join(tempDir(), "db")
  for (const e of entries) {
    if (e.header.name !== backup.FILES_PREFIX + "local-base.db") continue
    fs.writeFileSync(p, e.body, { mode: 0o600 })
    execOn(p, ...statements)
    e.body = new Uint8Array(fs.readFileSync(p))
    reseal(entries)
    return
  }
  throw new Error("no database in the backup")
}

/** Describes every path under a directory, by mode and content. A refusal must leave it the same. */
export const tree = (base: string, ...skip: ReadonlyArray<string>): string => {
  const lines: Array<string> = []
  const walk = (p: string) => {
    let info: fs.Stats
    try {
      info = fs.lstatSync(p)
    } catch {
      return
    }
    const rel = relative(base, p) || "."
    if (skip.some((s) => rel === s || rel.startsWith(s + sep))) return
    let line = `${rel} ${info.mode.toString(8)}`
    if (info.isFile()) line += " " + createHash("sha256").update(fs.readFileSync(p)).digest("hex")
    lines.push(line)
    if (info.isDirectory()) for (const n of fs.readdirSync(p)) walk(join(p, n))
  }
  walk(base)
  return lines.sort().join("\n")
}

export const leftovers = (parent: string): Array<string> =>
  fs.readdirSync(parent).filter((n) => n.startsWith(backup.TEMPORARY_PREFIX))

/** Runs an effect with the test's environment, for its exit: a crash is a defect. */
export const exitOf = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromiseExit(provided(e))

export const ISSUER_A = "https://accounts.example.com"

/** Runs statements through the store. */
export const onRootDB = (path: string, ...statements: ReadonlyArray<string>) =>
  withStore(path, (st) =>
    Effect.gen(function* () {
      for (const s of statements) yield* st.sql.unsafe(s)
    })
  )

/** One of a backup's own files. */
export const entryOf = (entries: ReadonlyArray<Entry>, name: string): Entry => {
  const e = entries.find((x) => x.header.name === backup.FILES_PREFIX + name)
  if (e === undefined) throw new Error(`no ${name} in the backup`)
  return e
}

/** Rewrites one of a backup's files as text, and makes its manifest match. */
export const rewriteEntry = (name: string, change: (s: string) => string) => (entries: Array<Entry>) => {
  const e = entryOf(entries, name)
  const was = Buffer.from(e.body).toString()
  const now = change(was)
  if (now === was) throw new Error(`${name} did not change`)
  e.body = new TextEncoder().encode(now)
  reseal(entries)
}

/** A copy of a backup with its entries changed: in place, or by returning others. */
export const crafted = async (
  file: string,
  edit: (entries: Array<Entry>) => ReadonlyArray<Entry> | void
): Promise<string> => {
  const entries = await read(file)
  const out = join(tempDir(), "crafted" + backup.EXTENSION)
  pack(out, edit(entries) ?? entries)
  return out
}

/** A database file that isn't one, as a broken disk leaves it. */
const breakDatabase = (r: Root) => {
  for (const suffix of ["-wal", "-shm"]) fs.rmSync(r.db + suffix, { force: true })
  fs.writeFileSync(r.db, "not a database ".repeat(400), { mode: 0o600 })
}

/** Where a restore goes: over the root the backup came from, onto a new one, or over one that can't be read. */
type Onto = "its root" | "a new root" | "a broken root"

/** What happened between a backup and its restore. */
export interface Scene {
  /** Statements the root held already when it was backed up. */
  readonly both?: ReadonlyArray<string>
  /** Statements run on the root since the backup. */
  readonly root?: ReadonlyArray<string>
  /** Statements run on the backup's database, as someone crafting a file could. */
  readonly file?: ReadonlyArray<string>
  readonly entries?: (entries: Array<Entry>) => ReadonlyArray<Entry> | void
  readonly onto?: Onto | undefined
  readonly bringBack?: ReadonlyArray<string>
  readonly opts?: Options
}

/** Sets a scene: one real root and its backup, each changed as asked, and where the restore goes. */
export const setScene = async (scene: Scene = {}) => {
  const onto = scene.onto ?? "its root"
  const readOnly = onto === "a new root" && scene.both === undefined && scene.root === undefined
  const { r, secret } = readOnly ? await plantedRoot() : await newRoot()
  let file = (await goodBackupResult()).output
  if (scene.both !== undefined) {
    await onRootDB(r.db, ...scene.both)
    file = (await create(r, false)).output
  }
  const { file: statements = [], entries } = scene
  if (statements.length > 0 || entries !== undefined) {
    file = await crafted(file, (e) => {
      if (statements.length > 0) editDB(e, ...statements)
      return entries?.(e)
    })
  }
  if (scene.root !== undefined) await onRootDB(r.db, ...scene.root)
  if (onto === "a broken root") breakDatabase(r)
  const target = onto === "a new root" ? join(tempDir(), "target") : r.dir
  const db = join(target, "local-base.db")
  const stageAgain = (bringBack: ReadonlyArray<string> = scene.bringBack ?? []) =>
    stage(file, target, onto !== "a new root" || fs.existsSync(target), bringBack, scene.opts)
  return { r, secret, file, target, db, stageAgain }
}

/** Sets a scene and stages its restore. */
export const staged = async (scene: Scene = {}) => {
  const set = await setScene(scene)
  return { ...set, s: await ok(set.stageAgain()) }
}

/** The report a scene's restore gives, with nothing restored. */
export const reportOf = async (scene: Scene = {}): Promise<Report> => {
  const { s } = await staged(scene)
  s.discard()
  return s.report
}

/** Restores a scene, as a person who says yes does. */
export const restored = async (scene: Scene = {}) => {
  const set = await staged(scene)
  return { ...set, report: set.s.report, done: await ok(set.s.commit()) }
}

/** Why a scene's restore is refused. It leaves nothing behind. */
export const refusalOf = async (scene: Scene): Promise<string> => {
  const { target, stageAgain } = await setScene(scene)
  const before = tree(dirname(target), "root/runtime")
  const err = await fail(stageAgain())
  expect(err).toBeInstanceOf(backup.Refused)
  expect(tree(dirname(target), "root/runtime")).toBe(before)
  return text(err)
}

export const works = (dbPath: string, secret: string) =>
  withStore(dbPath, (st) =>
    Effect.map(
      Effect.orElseSucceed(st.resolveAPIKey(secret), () => undefined),
      (k) => k !== undefined && k !== null && k.revokedAt === undefined
    )
  )

/** Runs f with some of the test's environment changed. */
export const withEnv = async <A>(env: Record<string, string>, f: () => Promise<A>): Promise<A> => {
  const was = { ...testEnv }
  Object.assign(testEnv, env)
  try {
    return await f()
  } finally {
    for (const k of Object.keys(testEnv)) delete testEnv[k]
    Object.assign(testEnv, was)
  }
}

const DATABASE_FILES = ["local-base.db", "local-base.db-wal", "local-base.db-shm", "local-base.db-journal"]

/**
 * What a root held, to see that it was put back. The database is checked apart, because a restore takes it out
 * of write-ahead logging to move it, which rewrites part of its header.
 */
export const rootAsItIs = (rootDir: string, ...skip: ReadonlyArray<string>) => {
  const dbPath = join(rootDir, "local-base.db")
  return {
    rest: tree(rootDir, ...skip, ...DATABASE_FILES),
    database: new Uint8Array(fs.readFileSync(dbPath)),
    mode: fs.statSync(dbPath).mode
  }
}

/** The file format versions, the change counter, and the version that wrote it. */
const headerBytesTheSwitchChanges = (at: number) =>
  at === 18 || at === 19 || (at >= 24 && at <= 27) || (at >= 92 && at <= 99)

/**
 * Checks everything but the database byte for byte, and the database down to those header bytes. All a killed
 * process may leave beside it is what holds nothing: an empty -wal, or a journal SQLite has finished with,
 * which it ignores.
 */
export const isPutBack = (was: ReturnType<typeof rootAsItIs>, rootDir: string, ...skip: ReadonlyArray<string>) => {
  expect(tree(rootDir, ...skip, ...DATABASE_FILES)).toBe(was.rest)
  const dbPath = join(rootDir, "local-base.db")
  const now = new Uint8Array(fs.readFileSync(dbPath))
  expect(now.length).toBe(was.database.length)
  let differs = -1
  for (let at = 0; at < now.length; at++) {
    if (now[at] !== was.database[at] && !headerBytesTheSwitchChanges(at)) {
      differs = at
      break
    }
  }
  expect(differs).toBe(-1)
  expect(fs.statSync(dbPath).mode).toBe(was.mode)
  if (fs.existsSync(dbPath + "-wal")) expect(fs.statSync(dbPath + "-wal").size).toBe(0)
  for (const suffix of ["-wal", "-journal"]) {
    if (fs.existsSync(dbPath + suffix)) expect([suffix, fs.statSync(dbPath + suffix).mode & 0o077]).toEqual([suffix, 0])
  }
  expect(fs.existsSync(dbPath + "-shm")).toBe(false)
  if (fs.existsSync(dbPath + "-journal")) {
    const head = new Uint8Array(fs.readFileSync(dbPath + "-journal")).subarray(0, 8)
    expect([...head].every((b) => b === 0)).toBe(true)
  }
}

/** Runs one query on a database opened read-only, as a backup reads one. */
const readOnlyQuery = (path: string, query: string) =>
  ok(withReadOnly(path, {}, ({ sql }) => Effect.map(sql.unsafe(query).values, (r) => r[0]?.[0])))

/** SQLite finds it sound, and it holds the root's key. */
export const wholeDatabase = async (path: string) => {
  expect(await readOnlyQuery(path, "PRAGMA integrity_check")).toBe("ok")
  expect(Number(await readOnlyQuery(path, "SELECT COUNT(*) FROM api_keys"))).toBeGreaterThan(0)
}

/** Opens a database as a command does, writes to it, and checks it's in write-ahead logging. */
export const takesAWrite = async (dbPath: string) => {
  await onRootDB(dbPath, `UPDATE api_keys SET name = name`)
  expect(Store.inWAL(dbPath)).toBe(true)
}

/** How many rows a query on a database opened through the store counts. */
export const countOn = (dbPath: string, query: string, params: ReadonlyArray<unknown> = []) =>
  withStore(dbPath, (st) => Effect.map(st.sql.unsafe(query, [...params]).values, (r) => Number(r[0]?.[0])))

export const keysNamed = (dbPath: string, name: string) =>
  countOn(dbPath, "SELECT COUNT(*) FROM api_keys WHERE name = ?", [name])

/** The options that make a busy database cost milliseconds: each read waits a little, a step keeps trying for wait. */
export const shortBusyWaits = (wait: number): Options => ({ busyWait: Math.max(wait, 1), readBusyMillis: 20 })

const held: Array<() => void> = []

/** Lets go of every database holdLock took; each test file that holds one runs it after each test. */
export const releaseHeld = () => {
  for (const release of held.splice(0)) release()
}

/** SQLite on macOS needs a writer to create the WAL sidecars. Closing a writer
 * last can remove them on Linux. Leave a reader attached until the writer closes. */
export const prepareLiveRead = (dbPath: string): void => {
  const writer = new Database(dbPath)
  let reader: Database | undefined
  try {
    writer.query("SELECT COUNT(*) FROM sqlite_master").values()
    reader = new Database(dbPath, { readonly: true })
    reader.query("SELECT COUNT(*) FROM sqlite_master").values()
  } finally {
    writer.close()
    reader?.close()
  }
  expect(fs.existsSync(dbPath + "-shm")).toBe(true)
}

/** An exclusive lock on a database with a shared-memory sidecar. */
export const holdLock = (dbPath: string): (() => void) => {
  prepareLiveRead(dbPath)
  return holdLockNow(dbPath)
}

/** Lock after the read path has been chosen. */
export const holdLockNow = (dbPath: string): (() => void) => {
  const db = new Database(dbPath)
  expect(db.query("PRAGMA locking_mode=EXCLUSIVE").values()[0]?.[0]).toBe("exclusive")
  db.run("BEGIN EXCLUSIVE")
  let released = false
  const release = () => {
    if (released) return
    released = true
    try {
      db.run("ROLLBACK")
    } catch {
      // nothing held
    }
    db.close()
  }
  held.push(release)
  return release
}

/** Puts a database back as a version before write-ahead logging left it, with no store involved. */
export const inRollbackMode = (dbPath: string) => {
  const db = new Database(dbPath)
  try {
    expect(db.query("PRAGMA journal_mode=DELETE").values()[0]?.[0]).toBe("delete")
  } finally {
    db.close()
  }
}

/** Leaves a root as a clean stop does, with only the main database file. */
export const stoppedCleanly = async (dbPath: string) => {
  await onRootDB(dbPath)
  for (const suffix of ["-wal", "-shm"]) expect([suffix, fs.existsSync(dbPath + suffix)]).toEqual([suffix, false])
}

/** A -wal left beside a database gets replayed into it, so a restored one has none of these beside it. */
export const noWorkingFilesBeside = (dbPath: string) => {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    expect([suffix, fs.existsSync(dbPath + suffix)]).toEqual([suffix, false])
  }
}

// The second process: test/backup/process.ts.

const PROCESS = join(import.meta.dir, "process.ts")

const processEnv = () => ({ ...process.env, ...testEnv })

/** Runs process.ts to its end, and gives back what it printed and how it ended. */
export const inAnotherProcess = (...args: ReadonlyArray<string>) => {
  const r = Bun.spawnSync([process.execPath, PROCESS, ...args], { env: processEnv(), stdout: "pipe", stderr: "pipe" })
  return { out: r.stdout.toString() + r.stderr.toString(), signal: r.signalCode ?? "", code: r.exitCode }
}

/** Starts process.ts and leaves it running. `says` waits until it has printed something. */
export const spawnProcess = (...args: ReadonlyArray<string>) => {
  const proc = Bun.spawn([process.execPath, PROCESS, ...args], { env: processEnv(), stdout: "pipe", stderr: "inherit" })
  const out = proc.stdout.getReader()
  let said = ""
  return {
    exited: proc.exited,
    kill: (signal: NodeJS.Signals) => proc.kill(signal),
    says: async (expected: string) => {
      while (!said.includes(expected)) {
        const { value, done } = await out.read()
        if (done) throw new Error(`the other process ended: ${said}`)
        said += new TextDecoder().decode(value)
      }
      return said
    }
  }
}

export const REVOKE_ALL_KEYS = `UPDATE api_keys SET revoked_at = '2026-11-02T00:00:00.000Z' WHERE revoked_at IS NULL`

/**
 * Has a real process commit these statements, optionally start a large write and not
 * finish it, and be killed. What it committed is then only in the -wal.
 */
export const crashWhileWriting = (dbPath: string, unfinished: boolean, ...committed: ReadonlyArray<string>) => {
  const r = inAnotherProcess("crash-writer", dbPath, unfinished ? "1" : "", committed.join("\x1f"))
  if (r.signal !== "SIGKILL") throw new Error(`the writer wasn't killed: ${r.out}`)
  if (!fs.existsSync(dbPath + "-wal") || fs.statSync(dbPath + "-wal").size === 0) {
    throw new Error("no -wal after the crash, so this tests nothing")
  }
}

/** Asks another process for the lock a restore takes, without waiting: what it was told. */
export const triesForTheLock = (dbPath: string): string => {
  const r = inAnotherProcess("try-lock", dbPath)
  const line = r.out.split("\n").find((l) => l.startsWith("result: "))
  if (line === undefined) throw new Error(`the other process said nothing: ${r.out}`)
  return line.slice("result: ".length)
}

/**
 * A process that has opened a database and is doing nothing until told to write. It's spoken to over two
 * FIFOs, synchronously, so that a commit's step hook can have it write.
 */
interface IdleProcess {
  /** Has it write ("key" renames every key, "row" adds a row), and says what it was told. */
  readonly write: (kind: "key" | "row", value: string) => string
  /** Lets it close its store and exit. */
  readonly stop: () => Promise<void>
  /** Ends it with no chance to close anything. */
  readonly kill: () => Promise<void>
}

const idle: Array<IdleProcess> = []

/** Kills every idle process still running; each test file that starts one runs it after each test. */
export const killIdle = async () => {
  for (const p of idle.splice(0)) await p.kill()
}

export const idleStore = (dbPath: string): IdleProcess => {
  const d = tempDir()
  const commands = join(d, "commands")
  const replies = join(d, "replies")
  for (const fifo of [commands, replies]) {
    const made = Bun.spawnSync(["mkfifo", "-m", "600", fifo])
    if (made.exitCode !== 0) throw new Error(`mkfifo: ${made.stderr.toString()}`)
  }
  const proc = Bun.spawn([process.execPath, PROCESS, "idle-store", dbPath, commands, replies], {
    env: processEnv(),
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit"
  })
  // In the order the other process opens them, so that neither waits on the other.
  const input = fs.openSync(commands, "w")
  const output = fs.openSync(replies, "r")
  let gone = false
  const close = () => {
    for (const fd of [input, output]) {
      try {
        fs.closeSync(fd)
      } catch {
        // already closed
      }
    }
  }
  const line = () => {
    const l = readLine(output)
    if (l === undefined) throw new Error("the other process ended")
    return l
  }
  const p: IdleProcess = {
    write: (kind, value) => {
      fs.writeSync(input, `${kind} ${value}\n`)
      return line()
    },
    stop: async () => {
      if (gone) return
      gone = true
      fs.closeSync(input)
      while (readLine(output) !== undefined) {
        // what it says as it goes
      }
      fs.closeSync(output)
      expect(await proc.exited).toBe(0)
    },
    kill: async () => {
      if (gone) return
      gone = true
      proc.kill("SIGKILL")
      await proc.exited
      close()
    }
  }
  idle.push(p)
  const first = line()
  if (first !== "ready") throw new Error(`the other process: ${first}`)
  return p
}

/** The database inside a backup, written out to a file of its own. */
export const databaseIn = async (archive: string): Promise<string> => {
  for (const e of await read(archive)) {
    if (e.header.name !== backup.FILES_PREFIX + "local-base.db") continue
    const copied = join(tempDir(), "copied.db")
    fs.writeFileSync(copied, e.body, { mode: 0o600 })
    return copied
  }
  throw new Error("the backup holds no database")
}

/** Why a file is refused onto a new root, which leaves nothing behind. */
export const fileRefusal = async (file: string): Promise<string> => {
  const parent = tempDir()
  const err = await fail(stage(file, join(parent, "target"), false))
  expect(err).toBeInstanceOf(backup.Refused)
  expect(fs.readdirSync(parent)).toEqual([])
  return text(err)
}

/** The report a backup gives onto a new root, with its entries changed first if asked. */
export const stageFile = async (
  file: string,
  edit?: (entries: Array<Entry>) => ReadonlyArray<Entry> | void
): Promise<Report> => {
  const s = await ok(stage(edit === undefined ? file : await crafted(file, edit), join(tempDir(), "new"), false))
  s.discard()
  return s.report
}

export const withUmask = async <A>(mask: number, f: () => Promise<A>): Promise<A> => {
  const was = process.umask(mask)
  try {
    return await f()
  } finally {
    process.umask(was)
  }
}

/** Commits a staged restore with a test's hooks: what came of it, and the root as it was. */
export const committing = async <S extends Pick<Awaited<ReturnType<typeof staged>>, "r" | "s">>(
  set: S,
  opts: Options
) => {
  const before = rootAsItIs(set.r.dir, "runtime", ".before-restore")
  set.s.opts = opts
  const exit = await Effect.runPromiseExit(Effect.result(provided(set.s.commit())))
  const came =
    exit._tag === "Failure"
      ? ("crashed" as const)
      : exit.value._tag === "Failure"
        ? exit.value.failure
        : exit.value.success
  return { ...set, before, came }
}

/** A hook that fails, or crashes, when a commit or its undo reaches a step. */
export const stopAt = (step: string, how: "fail" | "crash"): Options => ({
  step: (at) => {
    if (at !== step) return undefined
    if (how === "crash") throw new Error("crash")
    return new Error(`injected at ${at}`)
  }
})

/** A hook that runs f when a commit reaches a step. */
export const during = (step: string, f: () => void): Options => ({
  step: (at) => {
    if (at === step) f()
    return undefined
  }
})
