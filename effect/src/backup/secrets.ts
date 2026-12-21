// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a root holds that is secret, and the reads of a root's database a backup makes
 * (internal/backup/secrets.go).
 */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import * as fs from "node:fs"
import { basename, join } from "node:path"
import * as J from "../models/gojson.ts"
import { isNotExist, readOwnedRegular } from "../safefile/safefile.ts"
import * as Store from "../store/store.ts"
import { dsn } from "../store/handle.ts"
import {
  columnExists,
  count,
  exec,
  isBusy,
  isUnfinishedWrite,
  retryBusy,
  tableExists,
  withConn,
  withReadOnly
} from "./db.ts"
import { openConn } from "./db.ts"
import { BackupError, failure, messageOf, wrap } from "./errors.ts"
import { type Options } from "./options.ts"
import {
  KIND_DOWNLOAD,
  KIND_GITHUB,
  KIND_HF_TOKEN,
  KIND_OIDC,
  KIND_OTLP_HEADERS,
  KIND_SMTP,
  putBackCommand,
  secretName
} from "./putback.ts"

/**
 * RemovedSecret names something --exclude-secrets took out, and how to put it back. It never holds a
 * value. A restore builds its command from the fields, checked, and never prints restore, which a file
 * can say anything in. restore stays for older versions, which print it.
 */
export interface RemovedSecret {
  name: string
  restore: string
  kind: string
  id: string
  /** A sign-in provider's name, for --name. */
  label: string
  issuer: string
  clientId: string
  origins: ReadonlyArray<string>
  /** Names only. */
  headers: ReadonlyArray<string>
}

export const removedSecret = (r: Partial<RemovedSecret>): RemovedSecret => ({
  name: "",
  restore: "",
  kind: "",
  id: "",
  label: "",
  issuer: "",
  clientId: "",
  origins: J.NIL,
  headers: J.NIL,
  ...r
})

/**
 * secretSet is what a root holds that is secret. With --exclude-secrets, reduced holds the files that
 * keep what still validates, and dropped the ones left out altogether: a blank client secret would stop
 * the gateway, since a refused file stops serve.
 */
export interface SecretSet {
  names: Array<string>
  removed: Array<RemovedSecret>
  readonly reduced: Map<string, Uint8Array>
  readonly dropped: Set<string>
}

const found = (s: SecretSet, r: RemovedSecret, exclude: boolean): void => {
  r.name = secretName(r)
  if (!exclude) {
    s.names.push(r.name)
    return
  }
  // This root's own data, so the command is the same whether or not a restore could check it.
  r.restore = putBackCommand(r, false).command
  s.removed.push(r)
}

/** A JSON object as Go's map[string]any holds it: keys sorted, the last of a repeated key kept. */
type GoValue = J.JValue

const asGoMap = (v: J.JValue): J.JValue => {
  switch (v.t) {
    case "object": {
      const m = new Map<string, J.JValue>()
      for (const [k, x] of v.entries) m.set(k, asGoMap(x))
      const keys = [...m.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
      return { t: "object", entries: keys.map((k) => [k, m.get(k) ?? { t: "null" }] as const) }
    }
    case "array":
      return { t: "array", items: v.items.map(asGoMap) }
    default:
      return v
  }
}

const get = (v: GoValue | undefined, key: string): GoValue | undefined =>
  v?.t === "object" ? v.entries.find(([k]) => k === key)?.[1] : undefined
const str = (v: GoValue | undefined): string => (v?.t === "string" ? v.v : "")
const items = (v: GoValue | undefined): ReadonlyArray<GoValue> => (v?.t === "array" ? v.items : [])

/** readJSON reads a root's file through the check that refuses a link or another user's file. */
const readJSON = (path: string) =>
  Effect.gen(function* () {
    const raw = yield* readOwnedRegular(path)
    const tree = J.parseFirst(raw)
    if (tree instanceof J.GoJsonError || (tree.t !== "object" && tree.t !== "null")) {
      return yield* failure(`${basename(path)} is not valid JSON`)
    }
    return asGoMap(tree)
  })

/** readJSON, with a missing file as undefined. */
const readJSONIfThere = (path: string) =>
  readJSON(path).pipe(Effect.catchIf(isNotExist, () => Effect.succeed(undefined)))

const readAccess = (s: SecretSet, rootDir: string, exclude: boolean) =>
  Effect.gen(function* () {
    const rel = "ui-access.json"
    const doc = yield* readJSONIfThere(join(rootDir, rel))
    if (doc === undefined) return
    const provider = get(doc, "provider")
    const regs = items(get(provider, "registrations"))
    const kept: Array<GoValue> = []
    for (const item of regs) {
      const kind = str(get(item, "kind"))
      const id = str(get(item, "id"))
      const name = str(get(item, "name"))
      let secret = str(get(item, "clientSecret"))
      const auth = get(item, "clientAuthentication")
      if (auth?.t === "object" && secret === "") secret = str(get(auth, "clientSecret"))
      if (secret === "") {
        kept.push(item)
        continue
      }
      if (kind === "oidc") {
        found(
          s,
          removedSecret({
            kind: KIND_OIDC,
            id,
            label: name,
            issuer: str(get(item, "issuer")),
            clientId: str(get(item, "clientId"))
          }),
          exclude
        )
      } else {
        found(s, removedSecret({ kind: KIND_GITHUB, id }), exclude)
      }
    }
    if (!exclude || kept.length === regs.length) return
    if (kept.length === 0) {
      s.dropped.add(rel)
      return
    }
    // provider is an object: it held the registrations.
    const next: J.JValue =
      doc.t === "object"
        ? {
            t: "object",
            entries: doc.entries.map(([k, v]) =>
              k === "provider" && v.t === "object"
                ? ([
                    k,
                    {
                      t: "object",
                      entries: v.entries.map(([pk, pv]) =>
                        pk === "registrations" ? ([pk, { t: "array", items: kept }] as const) : ([pk, pv] as const)
                      )
                    }
                  ] as const)
                : ([k, v] as const)
            )
          }
        : doc
    s.reduced.set(rel, new TextEncoder().encode(J.stringify(next, "  ") + "\n"))
  })

const readEmail = (s: SecretSet, rootDir: string, exclude: boolean) =>
  Effect.gen(function* () {
    const rel = "email-delivery.json"
    const doc = yield* readJSONIfThere(join(rootDir, rel))
    if (doc === undefined) return
    if (str(get(get(doc, "authentication"), "password")) === "") return
    found(s, removedSecret({ kind: KIND_SMTP }), exclude)
    if (exclude) s.dropped.add(rel)
  })

const readProfiles = (s: SecretSet, rootDir: string, exclude: boolean) =>
  Effect.gen(function* () {
    const rel = "credentials/auth-profiles.json"
    const doc = yield* readJSONIfThere(join(rootDir, rel))
    if (doc === undefined) return
    for (const p of items(get(doc, "profiles"))) {
      const id = str(get(p, "id"))
      const list = get(p, "origins")
      const origins = list?.t === "array" ? list.items.flatMap((o) => (o.t === "string" ? [o.v] : [])) : []
      const h = get(p, "headers")
      const headers = h?.t === "object" ? h.entries.map(([k]) => k).sort() : []
      found(
        s,
        removedSecret({
          kind: KIND_DOWNLOAD,
          id,
          origins: origins.length === 0 ? J.NIL : origins,
          headers: headers.length === 0 ? J.NIL : headers
        }),
        exclude
      )
    }
    // A profile holds nothing but its secret values, so the file goes whole.
    if (exclude) s.dropped.add(rel)
  })

export const readSecrets = (rootDir: string, dbPath: string, exclude: boolean, o: Options) =>
  Effect.gen(function* () {
    const s: SecretSet = { names: [], removed: [], reduced: new Map(), dropped: new Set() }
    const { hf, otel } = yield* configSecrets(dbPath, o)
    if (hf) found(s, removedSecret({ kind: KIND_HF_TOKEN }), exclude)
    if (otel) found(s, removedSecret({ kind: KIND_OTLP_HEADERS }), exclude)
    yield* readAccess(s, rootDir, exclude)
    yield* readEmail(s, rootDir, exclude)
    yield* readProfiles(s, rootDir, exclude)
    s.names.sort()
    return s
  })

/** readableDatabase says whether a database can be read without changing anything. */
export const readableDatabase = (path: string, o: Options) =>
  withReadOnly(path, o, (c) => Effect.asVoid(count(c.sql, `SELECT COUNT(*) FROM sqlite_master`)))

/**
 * UnfinishedWrite says what to do about a root whose database a process left mid-write, or "" when
 * there is none. It changes nothing.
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
 * readRoot says which file to read a root's database through, for all of one command's reads. Reading it
 * directly would leave a -shm and a -wal behind on a stopped root, and fail on one that can't be
 * written. done removes any private copy. A read that fails for a reason of its own comes back here as no
 * error, so that the step that needs the data can say what happened.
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

/** quote makes a path safe to paste into a shell. */
export const quote = (s: string): string => "'" + s.replaceAll("'", `'\\''`) + "'"

/**
 * busyMessage is what a person reads when the database stayed busy, with the command to run again. It
 * names no command to stop anything: `local-base stop` also disables the service, which is far too much
 * for a lock that will pass. Its last words name the step, so that a report says where, and no raw
 * SQLite error reaches them.
 */
export const busyMessage = (rootDir: string, retry: string, err: unknown): string => {
  const step = messageOf(err).split(":")[0] ?? ""
  return `The database on ${rootDir} is busy: the gateway or another command is writing to it. Nothing was changed. Try again in a moment: ${retry}. If it keeps happening, stop the gateway, or whatever else is writing. (This was while ${step}.)`
}

/**
 * configSecrets reads the database directly: an older one may lack a column, and being wrong here would
 * print the wrong warning.
 */
export const configSecrets = (dbPath: string, o: Options) =>
  withReadOnly(dbPath, o, ({ sql }) =>
    Effect.gen(function* () {
      const read = (column: string) =>
        Effect.gen(function* () {
          if (!(yield* columnExists(sql, "config", column))) return false
          return (yield* count(sql, `SELECT COUNT(*) FROM config WHERE ${column} != ''`)) > 0
        }).pipe(Effect.mapError(wrap("reading the settings")))
      const hf = yield* read("hf_token")
      const otel = yield* read("otel_headers")
      return { hf, otel }
    })
  )

export const migrationLevel = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    if (!(yield* tableExists(sql, "__drizzle_migrations"))) return 0
    return yield* count(sql, `SELECT COUNT(*) FROM "__drizzle_migrations"`)
  })

export const appliedMigrations = (dbPath: string, o: Options) =>
  withReadOnly(dbPath, o, ({ sql }) => migrationLevel(sql).pipe(Effect.mapError(wrap("reading the migrations"))))

/** rowsLeftOut are rows that are not settings. They are dropped when a backup is written and again on restore. */
export const ROWS_LEFT_OUT: ReadonlyArray<string> = [
  "auth_browser_sessions",
  "local_sessions",
  "local_login_links",
  "auth_magic_link_tokens",
  "model_observed_memory",
  "model_runtime_capabilities",
  "config_activation"
]

/**
 * updateCache is what the last check for a newer version found. It isn't a setting: a file could use it
 * to show a version and a link of its own as available, keep that answer with a matching tag, or stop the
 * daily check with a time that never comes due. So a backup leaves it out, a restore deletes it, and a
 * restored root with the check on asks again.
 */
export const UPDATE_CACHE: ReadonlyArray<string> = ["update.latest", "update.url", "update.etag", "update.checked-at"]

export const presentRows = (dbPath: string, o: Options) =>
  withReadOnly(dbPath, o, ({ sql }) =>
    Effect.gen(function* () {
      const out: Array<string> = []
      for (const t of ROWS_LEFT_OUT) if (yield* tableExists(sql, t)) out.push(t)
      return out.length === 0 ? J.nil<string>() : out
    })
  ).pipe(Effect.mapError(wrap("reading the tables")))

/**
 * selectedModels are the ids a restored root would want installed. It reads through the store. An older
 * database that can't be read that way lists none, and any other failure is a failure.
 */
export const selectedModels = (dbPath: string, o: Options) =>
  withReadOnly(dbPath, o, ({ sql }) => Store.loadConfig(sql)).pipe(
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
      err instanceof Store.NotConfiguredError || messageOf(err).includes("no such ")
        ? Effect.succeed(J.nil<string>())
        : Effect.fail(wrap("reading the models")(err))
    )
  )

/** dropRows removes what a backup and a restored root must never hold. */
export const dropRows = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    for (const t of ROWS_LEFT_OUT) {
      const step = Effect.gen(function* () {
        if (!(yield* tableExists(sql, t))) return
        yield* exec(sql, `DELETE FROM ${t}`)
      })
      yield* step.pipe(Effect.mapError(wrap(t)))
    }
    if (yield* tableExists(sql, "go_settings")) {
      // So that start shows a first-run link again, on a root everyone is signed out of.
      yield* exec(sql, `DELETE FROM go_settings WHERE key = 'access.first-run-link-shown'`)
      // What the last check for a newer version found: a file's own answer would show as available.
      for (const key of UPDATE_CACHE) yield* exec(sql, `DELETE FROM go_settings WHERE key = ?`, [key])
    }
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
 * copyDatabase makes the database's copy for a backup. VACUUM INTO is a consistent copy that blocks no
 * reader, and a second one leaves out the pages of what was just removed, so a removed secret is not left
 * in free pages.
 */
export const copyDatabase = (from: string, to: string, stage: string, exclude: boolean, o: Options) =>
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
            if (yield* columnExists(sql, "config", "root")) yield* exec(sql, `UPDATE config SET root = ''`)
            if (exclude) {
              for (const column of ["hf_token", "otel_headers"]) {
                if (yield* columnExists(sql, "config", column)) yield* exec(sql, `UPDATE config SET ${column} = ''`)
              }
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
