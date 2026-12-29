// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Opening and closing the LocalBase database, and the store's handle. */
import type { Database } from "bun:sqlite"
import { Effect, type Semaphore } from "effect"
import type { SqlClient } from "effect/sql"
import * as fs from "node:fs"
import { dirname } from "node:path"
import * as config from "./config.ts"
import { InUseError, StoreError, WALRefusedError } from "./errors.ts"
import * as modelChoices from "./modelChoices.ts"
import { type HeldFile, holdFile, letGo } from "./heldFile.ts"
import * as keys from "./keys.ts"
import * as records from "./records.ts"
import { migrate, schemaVersion } from "./schema.ts"
import { plain, type Vault, vaultOf } from "../secrets/vault.ts"
import { errorText } from "../shared/errors.ts"
import { protectSecrets, rewriteFile } from "./secrets.ts"
import * as settings from "./settings.ts"
import {
  connect,
  dropWALOnClose,
  makeClientWithLock,
  SQLITE_BUSY,
  SQLITE_CANTOPEN,
  SQLITE_READONLY,
  sqliteCode,
  sqliteMessage
} from "./sqlite.ts"
import { transaction } from "./transactions.ts"
import {
  claimWAL,
  inWAL,
  markCleanStop,
  type Notice,
  privateCopy,
  readablePath,
  removeStage,
  SIDECARS,
  toStderr,
  walBelongs,
  walIsEmpty
} from "./walFiles.ts"

/** The most of a -wal file a checkpoint leaves behind, in bytes. */
export const WAL_SIZE_LIMIT = 64 << 20

/** How long a connection waits for another's lock before SQLITE_BUSY, in ms. */
export const BUSY_TIMEOUT_MS = 5000

/**
 * The "file:" name SQLite opens for path, with query after it. SQLite reads that name as a URI, so the
 * path is escaped: unescaped, a "?" or "#" in a root's path ends the file name and "%41" is read as
 * "A", and SQLite then opens another file than the one the store guards.
 */
export const dsn = (path: string, query: string): string => {
  if (process.platform === "win32") path = "/" + path.replaceAll("\\", "/")
  let escaped = ""
  for (const byte of new TextEncoder().encode(path)) {
    const c = String.fromCharCode(byte)
    escaped += /[A-Za-z0-9\-_.~$&+,/:;=@]/.test(c) ? c : "%" + byte.toString(16).toUpperCase().padStart(2, "0")
  }
  return "file://" + escaped + (query === "" ? "" : "?" + query)
}

/** Whether err was nothing can be written here, not the database being busy. */
const readOnlyRoot = (err: unknown): boolean => {
  const code = sqliteCode(err)
  return code === SQLITE_READONLY || code === SQLITE_CANTOPEN
}

const describe = (prefix: string) => (cause: unknown) =>
  new StoreError({ message: prefix + sqliteMessage(cause), cause })

/** Says what a person can do about a busy database, and keeps the cause for the log. */
const plainIfBusy = (err: StoreError): StoreError | InUseError =>
  sqliteCode(err) === SQLITE_BUSY ? new InUseError({ cause: err }) : err

/**
 * Creates the database file 0600 if it is missing, since SQLite would create it under the umask and it
 * holds secrets, and tightens the file and its journals if they exist. SQLite gives new
 * journals the database's mode. It never fails: what can't be changed or opened is said elsewhere.
 */
const makePrivate = (path: string): void => {
  try {
    fs.closeSync(fs.openSync(path, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600))
  } catch {
    // there already, or SQLite says why not
  }
  if (process.platform === "win32") return // the root ACL controls access on Windows
  for (const suffix of ["", ...SIDECARS]) {
    const p = path + suffix
    try {
      const info = fs.lstatSync(p)
      const perm = info.mode & 0o777
      if (info.isFile() && (perm & 0o077) !== 0) fs.chmodSync(p, perm & ~0o077)
    } catch {
      // root.tightenPermissions reports what stays loose
    }
  }
}

/** Runs a statement on db directly, before the client exists. */
const exec = (db: Database, statement: string) => Effect.try({ try: () => db.run(statement), catch: describe("") })

const closeQuietly = (db: Database) => {
  try {
    db.close(false)
  } catch {
    // the open already failed
  }
}

/**
 * Puts the database in write-ahead logging, so readers and a writer don't wait for each other. The
 * mode is stored in the file, so this is the one place that sets it, whatever a file says when it
 * arrives.
 */
const useWAL = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const rows = yield* sql
    .unsafe<{ journal_mode: string }>("PRAGMA journal_mode=WAL")
    .pipe(Effect.mapError(describe("could not set the database's journal mode: ")))
  const mode = String(rows[0]?.journal_mode ?? "")
  if (mode !== "wal") {
    return yield* new StoreError({
      message: `could not set the database's journal mode: it stayed ${JSON.stringify(mode)}`
    })
  }
})

export class Store {
  private closed = false
  /** Why its secrets couldn't be encrypted when it was opened, or "". */
  unprotected = ""

  constructor(
    /** The Effect SQL client over the store's one connection. */
    readonly sql: SqlClient.SqlClient,
    private readonly db: Database,
    /** The database, on a store that can write it; "" on a read-only one. */
    readonly path: string,
    /** A private copy being read, if there is one: see readablePath. */
    readonly stage: string,
    private readonly held: HeldFile | undefined,
    /** The semaphore that hands out the connection: see close. */
    private readonly lock: Semaphore.Semaphore,
    /** What encrypts and opens the secrets in it. */
    readonly secrets: Vault
  ) {}

  /**
   * Closes the connection, removes any copy, records a clean stop, and lets go of the file. It waits
   * for the connection first, so a statement or transaction another fiber is running finishes.
   */
  readonly close: Effect.Effect<void, StoreError> = Effect.suspend(() => {
    if (this.closed) return Effect.void
    this.closed = true
    return this.lock.withPermit(
      Effect.suspend(() => {
        let failure: unknown
        try {
          this.db.close(false)
        } catch (e) {
          failure = e
        }
        removeStage(this.stage)
        if (failure === undefined && this.path !== "") markCleanStop(this.path)
        letGo(this.held)
        return failure === undefined ? Effect.void : Effect.fail(describe("")(failure))
      })
    )
  })

  /**
   * Says that a write nobody is waiting on failed, so it isn't lost silently. what is a word from the
   * code.
   */
  writeFailed(what: string, err: unknown): Effect.Effect<void> {
    return Effect.logWarning("A background database write failed.").pipe(
      Effect.annotateLogs({
        event: `store.${what}-write-failed`,
        error: err instanceof Error ? err.message : String(err)
      })
    )
  }

  loadConfig() {
    return config.loadConfig(this)
  }
  hasConfig() {
    return config.hasConfig(this.sql)
  }
  saveConfig(c: config.Config) {
    return config.saveConfig(this, c)
  }
  saveConfigMarking(c: config.Config, ...values: ReadonlyArray<settings.SettingValue>) {
    return config.saveConfigMarking(this, c, values)
  }
  markRestartPending(c: config.Config) {
    return config.markRestartPending(this.sql, c)
  }
  markRestartPendingUnlessChanged(c: config.Config) {
    return config.markRestartPendingUnlessChanged(this.sql, c)
  }
  restartPending() {
    return config.restartPending(this.sql)
  }
  acknowledgeStatic(started: config.Config) {
    return config.acknowledgeStatic(this.sql, started)
  }

  listAPIKeys() {
    return keys.listAPIKeys(this.sql)
  }
  resolveAPIKey(presented: string) {
    return keys.resolveAPIKey(this.sql, presented)
  }
  createAPIKey(name: string, scopes: ReadonlyArray<string>) {
    return keys.createAPIKey(this.sql, name, scopes, 0)
  }
  createAPIKeyExpiring(name: string, scopes: ReadonlyArray<string>, expiresDays: number) {
    return keys.createAPIKey(this.sql, name, scopes, expiresDays)
  }
  apiKeyById(id: string) {
    return keys.apiKeyById(this.sql, id)
  }
  revokeAPIKey(id: string) {
    return keys.revokeAPIKey(this.sql, id)
  }
  rotateAPIKey(id: string) {
    return keys.rotateAPIKey(this.sql, id)
  }
  setAPIKeyScopes(id: string, scopes: ReadonlyArray<string>) {
    return keys.setAPIKeyScopes(this.sql, id, scopes)
  }
  deleteAPIKey(id: string) {
    return keys.deleteAPIKey(this.sql, id)
  }

  runtimeCapabilitiesFor(modelId: string, sha: string) {
    return records.runtimeCapabilitiesFor(this.sql, modelId, sha)
  }
  recordRuntimeCapabilities(r: records.RuntimeCapabilities) {
    return records.recordRuntimeCapabilities(this.sql, r)
  }
  toolCheckFor(modelId: string, sha: string) {
    return records.toolCheckFor(this.sql, modelId, sha)
  }
  forgetOtherToolChecks(s: records.ToolSubject) {
    return records.forgetOtherToolChecks(this.sql, s)
  }
  beginToolTry(s: records.ToolSubject) {
    return records.beginToolTry(this.sql, s)
  }
  recordToolMiss(s: records.ToolSubject) {
    return records.recordToolMiss(this.sql, s)
  }
  recordToolsWork(s: records.ToolSubject) {
    return records.recordToolsWork(this.sql, s)
  }
  observedPeaks(modelId: string, sha: string) {
    return records.observedPeaks(this.sql, modelId, sha)
  }
  recordObservedPeak(p: records.ObservedPeak) {
    return records.recordObservedPeak(this.sql, p)
  }
  forgetObservedPeaks(modelId: string) {
    return records.forgetObservedPeaks(this.sql, modelId)
  }
  voices() {
    return records.voices(this.sql)
  }
  countVoices() {
    return records.countVoices(this.sql)
  }

  saveImportedModel(id: string, definition: string) {
    return modelChoices.saveImportedModel(this.sql, id, definition)
  }
  importedModels() {
    return modelChoices.importedModels(this.sql)
  }
  importedModelById(id: string) {
    return modelChoices.importedModelById(this.sql, id)
  }
  deleteImportedModel(id: string) {
    return modelChoices.deleteImportedModel(this.sql, id)
  }
  backendChoice(modelId: string, deviceId: string) {
    return modelChoices.backendChoice(this.sql, modelId, deviceId)
  }
  setBackendChoice(modelId: string, deviceId: string, backendId: string, variantId: string) {
    return modelChoices.setBackendChoice(this.sql, modelId, deviceId, backendId, variantId)
  }
  resetBackendChoice(modelId: string, deviceId: string) {
    return modelChoices.resetBackendChoice(this.sql, modelId, deviceId)
  }
  setting(key: string) {
    return settings.setting(this.sql, key)
  }
  setSetting(key: string, value: string) {
    return settings.setSetting(this.sql, key, value)
  }
  settingInt(key: string) {
    return settings.settingInt(this.sql, key)
  }
  privateImportsAllowed() {
    return settings.privateImportsAllowed(this.sql)
  }
  localPathImportsAllowed() {
    return settings.localPathImportsAllowed(this.sql)
  }
  placement(modelId: string, deviceId: string) {
    return modelChoices.placement(this.sql, modelId, deviceId)
  }
  setPlacement(modelId: string, deviceId: string, p: modelChoices.Placement) {
    return modelChoices.setPlacement(this.sql, modelId, deviceId, p)
  }
  resetPlacement(modelId: string, deviceId: string) {
    return modelChoices.resetPlacement(this.sql, modelId, deviceId)
  }
}

export type OpenError = StoreError | InUseError | WALRefusedError

/** Opens a read-only store, saying on notice when it reads a copy. */
export const openReadOnlyWith = Effect.fnUntraced(function* (path: string, notice: Notice) {
  const refused = walBelongs(path)
  if (refused !== undefined) return yield* refused
  const { stage, read } = yield* readablePath(path, notice)
  const secrets = vaultOf(dirname(path))
  const opened = yield* Effect.result(attachReadOnly(read, stage, secrets))
  if (opened._tag === "Success") return opened.success
  // macOS's SQLite won't read a database in write-ahead logging in place, read-only, with a -shm but
  // no -wal, so read a copy.
  if (stage === "" && sqliteCode(opened.failure) === SQLITE_CANTOPEN && inWAL(path)) {
    const copy = yield* privateCopy(path, notice)
    return yield* attachReadOnly(copy.read, copy.stage, secrets)
  }
  return yield* opened.failure
})

/**
 * A read-only connection to read, which is stage's copy if stage isn't "". A private copy is opened
 * read-write, with query_only: macOS's SQLite can't open a database in write-ahead logging read-only
 * unless its -wal and -shm are already there, and a copy has no -shm. The copy is this process's
 * alone, and it goes when the store closes. On failure the copy is removed and the file let go.
 */
const attachReadOnly = (read: string, stage: string, secrets: Vault): Effect.Effect<Store, StoreError> => {
  const held = holdFile(read)
  const copy = stage !== ""
  return Effect.gen(function* () {
    const db = yield* connect(dsn(read, copy ? "" : "mode=ro"), !copy).pipe(Effect.mapError(describe("")))
    const ready = Effect.gen(function* () {
      yield* exec(db, `PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
      if (copy) yield* exec(db, "PRAGMA query_only = 1")
      const { sql, lock } = yield* makeClientWithLock(db, true)
      // Opening doesn't read the file, so an unreadable or unknown database fails here.
      yield* schemaVersion(sql)
      return new Store(sql, db, "", stage, held, lock, secrets)
    })
    return yield* ready.pipe(Effect.tapError(() => Effect.sync(() => closeQuietly(db))))
  }).pipe(
    Effect.tapError(() =>
      Effect.sync(() => {
        letGo(held)
        removeStage(stage)
      })
    )
  )
}

/** Opens an existing database without migrating or writing it. When it reads a copy, it says so on stderr. */
export const openReadOnly = (path: string) => openReadOnlyWith(path, toStderr)

/** openReadOnly without the note that it read a copy, for a read only incidental to what a command does. */
export const openReadOnlyQuiet = (path: string) => openReadOnlyWith(path, () => {})

/**
 * Encrypts what a database made before this version holds as text. What stops it is no reason not to start: the
 * secrets still work, `doctor` and the log say what is wrong, and the next open tries again.
 */
const protect = (store: Store, fresh: boolean) =>
  Effect.gen(function* () {
    yield* protectSecrets(store).pipe(Effect.catch((e) => Effect.sync(() => (store.unprotected = errorText(e)))))
    yield* Effect.ignore(rewriteFile(store.sql, fresh))
  })

/**
 * Opens (creating if needed) the database, applies pending migrations and encrypts the secrets in it. A database
 * LocalBase does not know is refused before any statement changes it. `secrets` is the root's own, unless the
 * database is a backup's.
 */
export const open = Effect.fnUntraced(function* (path: string, secrets: Vault = vaultOf(dirname(path))) {
  makePrivate(path)
  const held = holdFile(path)
  const refused = walBelongs(path)
  if (refused !== undefined) {
    letGo(held)
    return yield* refused
  }
  const clean = walIsEmpty(path)
  const opened = yield* Effect.result(
    Effect.gen(function* () {
      const db = yield* connect(dsn(path, ""), false).pipe(Effect.mapError(describe("")))
      const ready = Effect.gen(function* () {
        // busy_timeout: the gateway and CLI share this file; wait for another process's write lock
        // instead of failing with SQLITE_BUSY. journal_size_limit: what a checkpoint leaves of
        // the -wal file, so a burst doesn't keep its size.
        yield* exec(db, `PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
        yield* exec(db, "PRAGMA foreign_keys = 1")
        yield* exec(db, `PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT}`)
        dropWALOnClose(db)
        const { sql, lock } = yield* makeClientWithLock(db, false)
        const version = yield* schemaVersion(sql)
        yield* useWAL(sql)
        // Before anything is written: a -wal left by a process that is stopped from here on has to be known as this one's.
        if (clean && version !== 0) yield* claimWAL(sql, path)
        yield* transaction(sql, migrate(sql)).pipe(
          Effect.mapError((e) => (e instanceof StoreError ? e : describe("")(e)))
        )
        const store = new Store(sql, db, path, "", held, lock, secrets)
        if (secrets !== plain) yield* protect(store, version === 0)
        return store
      })
      return yield* ready.pipe(Effect.tapError(() => Effect.sync(() => closeQuietly(db))))
    })
  )
  if (opened._tag === "Failure") {
    letGo(held)
    // Nothing here can be written, and what it reads is still good.
    if (readOnlyRoot(opened.failure)) return yield* openReadOnly(path)
    return yield* plainIfBusy(opened.failure)
  }
  if (clean) yield* claimWAL(opened.success.sql, path)
  return opened.success
})

export const openScoped = (path: string) => Effect.acquireRelease(open(path), (s) => Effect.ignore(s.close))
