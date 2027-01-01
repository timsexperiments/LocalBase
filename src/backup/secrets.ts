// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a root holds that is secret, and the reads of a root's database a backup makes.
 */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import * as fs from "node:fs"
import { basename, join } from "node:path"
import { isObject } from "../shared/guards.ts"
import { isNotExist, readOwnedRegular } from "../safefile/safefile.ts"
import * as Store from "../store/store.ts"
import { dsn } from "../store/handle.ts"
import { count, exec, isBusy, isUnfinishedWrite, openConn, retryBusy, withConn, withReadOnly } from "./db.ts"
import { BackupError, failure, messageOf, wrap } from "./errors.ts"
import { type Options } from "./options.ts"
import {
  KIND_DOWNLOAD,
  KIND_OIDC,
  KIND_SMTP,
  columnSecret,
  putBackCommand,
  type RemovedSecret,
  removedSecret,
  secretName
} from "../secrets/putback.ts"
import { isSealed, usable } from "../secrets/envelope.ts"
import { openFields, type SecretFile } from "../secrets/files.ts"
import { plain, type Vault } from "../secrets/vault.ts"
import { secretColumns, setSecretColumn } from "../store/secrets.ts"
import { WEB_SEARCH_COUNT_KEY } from "../store/settings.ts"

/**
 * What a root holds that is secret, decrypted: a backup is read where the root's key isn't. reduced holds the
 * files that change on their way into a backup, and dropped the ones left out altogether: a blank client secret
 * would stop the gateway, since a refused file stops serve.
 */
export interface SecretSet {
  names: Array<string>
  removed: Array<RemovedSecret>
  readonly reduced: Map<string, Uint8Array>
  readonly dropped: Set<string>
  /** The names of those left out because they can't be decrypted. */
  readonly unreadable: Array<string>
}

const found = (s: SecretSet, r: RemovedSecret, exclude: boolean, unreadable = false): void => {
  r.name = secretName(r)
  if (!exclude && !unreadable) {
    s.names.push(r.name)
    return
  }
  if (unreadable && !exclude) s.unreadable.push(r.name)
  // This root's own data, so the command is the same whether or not a restore could check it.
  r.restore = putBackCommand(r, false).command
  s.removed.push(r)
}

type Json = Record<string, unknown>

const get = (v: unknown, key: string): unknown => (isObject(v) ? v[key] : undefined)
const str = (v: unknown): string => (typeof v === "string" ? v : "")
const items = (v: unknown): ReadonlyArray<unknown> => (Array.isArray(v) ? v : [])

/** A root's JSON object, read through the check that refuses a link or another user's file. */
const readJSONIfThere = (path: string) =>
  Effect.gen(function* () {
    const raw = yield* readOwnedRegular(path)
    const invalid = () => failure(`${basename(path)} is not valid JSON`)
    const doc = yield* Effect.try({ try: () => JSON.parse(new TextDecoder().decode(raw)) as unknown, catch: invalid })
    if (!isObject(doc)) return yield* invalid()
    return doc as Json
  }).pipe(Effect.catchIf(isNotExist, () => Effect.succeed(undefined)))

/** A file's JSON with its secrets opened, or undefined if the root doesn't have it. */
const readOpened = (rootDir: string, rel: SecretFile, vault: Vault) =>
  Effect.gen(function* () {
    const doc = yield* readJSONIfThere(join(rootDir, rel))
    return doc === undefined ? undefined : yield* openFields(vault, rel, doc)
  })

/** Puts a file in a backup as it reads decrypted. One that says the same goes in as it is. */
const reduce = (s: SecretSet, rootDir: string, rel: SecretFile, doc: Json) =>
  Effect.gen(function* () {
    if (JSON.stringify(yield* readJSONIfThere(join(rootDir, rel))) !== JSON.stringify(doc))
      s.reduced.set(rel, jsonBody(doc))
  })

const jsonBody = (doc: Json) => new TextEncoder().encode(JSON.stringify(doc, null, 2) + "\n")

const readAccess = (s: SecretSet, rootDir: string, exclude: boolean, vault: Vault) =>
  Effect.gen(function* () {
    const rel = "ui-access.json"
    const doc = yield* readOpened(rootDir, rel, vault)
    if (doc === undefined) return
    const provider = get(doc, "provider")
    const regs = items(get(provider, "registrations"))
    const kept: Array<unknown> = []
    for (const item of regs) {
      const secret = str(get(item, "clientSecret")) || str(get(get(item, "clientAuthentication"), "clientSecret"))
      if (secret !== "") {
        const oidc = removedSecret({
          kind: KIND_OIDC,
          id: str(get(item, "id")),
          label: str(get(item, "name")),
          issuer: str(get(item, "issuer")),
          clientId: str(get(item, "clientId")),
          origins: [str(get(doc, "origin"))].filter((o) => o !== "")
        })
        found(s, oidc, exclude, isSealed(secret))
      }
      if (secret === "" || (!exclude && !isSealed(secret))) kept.push(item)
    }
    if (kept.length === 0 && regs.length > 0) s.dropped.add(rel)
    else if (regs.length > 0)
      yield* reduce(s, rootDir, rel, { ...doc, provider: { ...(provider as Json), registrations: kept } })
  })

const readEmail = (s: SecretSet, rootDir: string, exclude: boolean, vault: Vault) =>
  Effect.gen(function* () {
    const rel = "email-delivery.json"
    const doc = yield* readOpened(rootDir, rel, vault)
    const password = str(get(get(doc, "authentication"), "password"))
    if (doc === undefined || password === "") return
    found(s, removedSecret({ kind: KIND_SMTP }), exclude, isSealed(password))
    if (exclude || isSealed(password)) s.dropped.add(rel)
    else yield* reduce(s, rootDir, rel, doc)
  })

const readProfiles = (s: SecretSet, rootDir: string, exclude: boolean, vault: Vault) =>
  Effect.gen(function* () {
    const rel = "credentials/auth-profiles.json"
    const doc = yield* readOpened(rootDir, rel, vault)
    if (doc === undefined) return
    const kept: Array<unknown> = []
    for (const p of items(get(doc, "profiles"))) {
      const origins = items(get(p, "origins")).filter((o) => typeof o === "string")
      const h = get(p, "headers")
      const headers = isObject(h) ? Object.keys(h).sort() : []
      const unreadable = isObject(h) && Object.values(h).some((v) => isSealed(str(v)))
      const profile = removedSecret({ kind: KIND_DOWNLOAD, id: str(get(p, "id")), origins, headers })
      found(s, profile, exclude, unreadable)
      if (!unreadable) kept.push(p)
    }
    // A profile holds nothing but its secret values, so without them the file goes whole.
    if (exclude || (kept.length === 0 && items(get(doc, "profiles")).length > 0)) s.dropped.add(rel)
    else yield* reduce(s, rootDir, rel, { ...doc, profiles: kept })
  })

/** The secrets in a database, each as it is after its key opened it. */
export const databaseSecrets = (dbPath: string, o: Options, vault: Vault) =>
  withReadOnly(dbPath, o, ({ sql }) =>
    Effect.gen(function* () {
      const all = yield* secretColumns(sql)
      return yield* Effect.forEach(all, (s) =>
        Effect.map(vault.open(s.value, s.context), (value) => ({ ...s, unreadable: isSealed(value) }))
      )
    }).pipe(Effect.mapError(wrap("reading the settings")))
  )

export const readSecrets = (rootDir: string, dbPath: string, exclude: boolean, o: Options, vault: Vault) =>
  Effect.gen(function* () {
    const s: SecretSet = { names: [], removed: [], reduced: new Map(), dropped: new Set(), unreadable: [] }
    for (const c of yield* databaseSecrets(dbPath, o, vault)) found(s, columnSecret(c), exclude, c.unreadable)
    yield* readAccess(s, rootDir, exclude, vault)
    yield* readEmail(s, rootDir, exclude, vault)
    yield* readProfiles(s, rootDir, exclude, vault)
    s.names.sort()
    return s
  })

/** Succeeds when the database can be read, without changing it, whichever version of LocalBase set it up. */
export const readableDatabase = (path: string, o: Options) =>
  withReadOnly(path, o, ({ sql }) =>
    Effect.gen(function* () {
      if ((yield* Store.schemaVersion(sql)) === 0) {
        return yield* new Store.StoreError({ message: "The database is not set up." })
      }
    })
  )

/**
 * Says what to do about a root whose database a process left mid-write, or "" when there is none. It changes
 * nothing.
 */
export const unfinishedWrite = (rootDir: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    const dbPath = join(rootDir, "local-base.db")
    // In write-ahead logging SQLite recovers a crash by itself, and reading this way would leave files.
    if (Store.inWAL(dbPath)) return ""
    const r = yield* Effect.result(readableDatabase(dbPath, {}))
    return r._tag === "Failure" && isUnfinishedWrite(r.failure) ? unfinishedWriteMessage(rootDir) : ""
  })

export const unfinishedWriteMessage = (rootDir: string): string =>
  `The database on ${rootDir} has a write that never finished, left by a process that stopped. Nothing was changed. To undo that write, run: local-base --root '${rootDir}' status. Then try again.`

/** Which file to read a root's database through, and how to let go of it. */
export interface Readable {
  readonly read: string
  readonly done: () => void
}

/**
 * Says which file to read a root's database through, for all of one command's reads. Reading it directly
 * would leave a -shm and a -wal behind on a stopped root, and fail on one that can't be written. done removes
 * any private copy. A read that fails for a reason of its own comes back here as no error, so that the step
 * that needs the data can say what happened.
 */
export const readRoot = (dbPath: string, o: Options) =>
  Effect.gen(function* () {
    const r = yield* Store.readablePath(dbPath)
    if (r.read !== dbPath) return r
    const err = yield* Effect.flip(readableDatabase(r.read, o)).pipe(Effect.orElseSucceed(() => undefined))
    if (err === undefined || isBusy(err) || isUnfinishedWrite(err)) return r
    // It's read in place because a -shm is there. That file may be what's wrong, and a copy doesn't use it.
    const copied = yield* Effect.result(Store.privateCopy(dbPath))
    return copied._tag === "Success" ? copied.success : r
  })

/**
 * What a person reads when the database stayed busy, with the command to run again. It names no command to
 * stop anything: `local-base stop` also disables the service, which is far too much for a lock that will
 * pass. Its last words name the step, so that a report says where, and no raw SQLite error reaches them.
 */
export const busyMessage = (rootDir: string, retry: string, err: unknown): string => {
  const step = messageOf(err).split(":")[0] ?? ""
  return `The database on ${rootDir} is busy: the gateway or another command is writing to it. Nothing was changed. Try again in a moment: ${retry}. If it keeps happening, stop the gateway, or whatever else is writing. (This was while ${step}.)`
}

/** The version of a root's database. */
export const databaseVersion = (dbPath: string, o: Options) =>
  withReadOnly(dbPath, o, ({ sql }) => Store.schemaVersion(sql)).pipe(Effect.mapError(wrap("reading the database")))

/** Whether a database has this table: one that an older version made lacks the newer ones. */
const hasTable = (sql: SqlClient.SqlClient, name: string) =>
  Effect.map(count(sql, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = '${name}'`), (n) => n > 0)

export const hasTools = (sql: SqlClient.SqlClient) => hasTable(sql, "tool_servers")

/** Rows that are not settings. They are dropped when a backup is written and again on restore. */
export const ROWS_LEFT_OUT: ReadonlyArray<string> = [
  "auth_browser_sessions",
  "local_sessions",
  "local_login_links",
  "auth_magic_link_tokens",
  "model_observed_memory",
  "model_runtime_capabilities",
  "model_tool_checks",
  "config_activation"
]

/**
 * What the last check for a newer version found. It isn't a setting: a file could use it to show a version
 * and a link of its own as available, keep that answer with a matching tag, or stop the daily check with a
 * time that never comes due. So a backup leaves it out, a restore deletes it, and a restored root with the
 * check on asks again.
 */
export const UPDATE_CACHE: ReadonlyArray<string> = ["update.latest", "update.url", "update.etag", "update.checked-at"]

/**
 * The ids a restored root would want installed. A root that isn't configured has none.
 */
export const selectedModels = (dbPath: string, o: Options) =>
  withReadOnly(dbPath, o, ({ sql }) => Store.loadConfig({ sql, secrets: plain })).pipe(
    Effect.map((cfg) => {
      const seen = new Set<string>()
      const out: Array<string> = []
      const add = (id: string) => {
        if (id !== "" && !seen.has(id)) {
          seen.add(id)
          out.push(id)
        }
      }
      for (const ids of Object.values(cfg.selected)) for (const id of ids) add(id)
      for (const id of Object.values(cfg.active)) add(id)
      return out.sort() as ReadonlyArray<string>
    }),
    Effect.catch((err) =>
      err instanceof Store.NotConfiguredError ? Effect.succeed([]) : Effect.fail(wrap("reading the models")(err))
    )
  )

/** Removes what a backup and a restored root must never hold. */
export const dropRows = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    for (const t of ROWS_LEFT_OUT) {
      if (yield* hasTable(sql, t)) yield* exec(sql, `DELETE FROM ${t}`).pipe(Effect.mapError(wrap(t)))
    }
    // So that start shows a first-run link again, on a root everyone is signed out of.
    yield* exec(sql, `DELETE FROM settings WHERE key = 'access.first-run-link-shown'`)
    // What the last check for a newer version found: a file's own answer would show as available. And how
    // many searches there were on a day, which isn't a setting either.
    for (const key of [...UPDATE_CACHE, WEB_SEARCH_COUNT_KEY])
      yield* exec(sql, `DELETE FROM settings WHERE key = ?`, [key])
  })

/** writePrivate writes a new file that is 0600 from its first moment, whatever the umask. */
export const writePrivateSync = (path: string, body: Uint8Array): void => {
  const fd = fs.openSync(path, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
  try {
    fs.fchmodSync(fd, 0o600)
    for (let off = 0; off < body.length;) off += fs.writeSync(fd, body, off)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

export const writePrivate = (path: string, body: Uint8Array): Effect.Effect<void, BackupError> =>
  Effect.try({ try: () => writePrivateSync(path, body), catch: (e) => failure(messageOf(e), e) })

const removeIfThere = (path: string) =>
  Effect.try({
    try: () => fs.rmSync(path, { force: true }),
    catch: (e) => failure(messageOf(e), e)
  })

/**
 * Makes the database's copy for a backup. VACUUM INTO is a consistent copy that blocks no reader, and a
 * second one leaves out the pages of what was just removed, so a removed secret is not left in free pages. The
 * secrets are decrypted in it, since the key stays here, and one that can't be is left out.
 */
export const copyDatabase = (from: string, to: string, stage: string, exclude: boolean, o: Options, vault: Vault) =>
  Effect.gen(function* () {
    // VACUUM INTO takes an empty file, and keeps its mode. The system SQLite takes one only as a URI.
    const first = join(stage, "database-first")
    yield* withReadOnly(from, o, ({ sql }) =>
      retryBusy(
        Effect.gen(function* () {
          yield* removeIfThere(first)
          yield* writePrivate(first, new Uint8Array(0))
          yield* exec(sql, `VACUUM INTO ?`, [dsn(first, "")])
        }),
        o
      )
    ).pipe(Effect.mapError(wrap("copying the database")))
    yield* Effect.ensuring(
      withConn(openConn(first, "", false, ["PRAGMA trusted_schema = OFF"]), ({ sql }) =>
        Effect.gen(function* () {
          yield* dropRows(sql).pipe(Effect.mapError(wrap("cleaning the copy")))
          const clean = Effect.gen(function* () {
            // A backup names no path. Restore sets this to the root it restores into.
            yield* exec(sql, `UPDATE config SET root = ''`)
            for (const s of yield* secretColumns(sql)) {
              yield* setSecretColumn(sql, s, exclude ? "" : usable(yield* vault.open(s.value, s.context)))
            }
          })
          yield* clean.pipe(Effect.mapError(wrap("cleaning the copy")))
          yield* writePrivate(to, new Uint8Array(0))
          yield* exec(sql, `VACUUM INTO ?`, [dsn(to, "")]).pipe(Effect.mapError(wrap("writing the copy")))
        })
      ),
      Effect.ignore(removeIfThere(first))
    )
  })

/** Whether this user owns what info describes. */
export const ownedByMe = (info: { readonly uid: number | bigint }): boolean =>
  Number(info.uid) === (process.getuid?.() ?? -1)
