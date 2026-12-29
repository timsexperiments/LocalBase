// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which of a root's stored secrets are encrypted and can be opened, and giving up those that can't. Never a value. */
import { Clock, Duration, Effect, Schedule } from "effect"
import { withOperation } from "../lease/lease.ts"
import { isObject } from "../shared/guards.ts"
import { struct } from "../shared/json.ts"
import { deleteSetting, setting } from "../store/settings.ts"
import { oldTextLeft, type SecretDatabase, secretColumns, setSecretColumn } from "../store/secrets.ts"
import { transaction } from "../store/transactions.ts"
import { type Context, isSealed } from "./envelope.ts"
import { encryptFiles, removeFromFiles, type SecretField, type SecretFile, secretsInFiles } from "./files.ts"
import {
  columnSecret,
  KIND_DOWNLOAD,
  KIND_OIDC,
  KIND_SMTP,
  forRoot,
  putBackCommand,
  type RemovedSecret,
  removedSecret,
  secretName
} from "./putback.ts"
import type { Store } from "../store/handle.ts"
import { SecretKeyError } from "./keyfile.ts"
import { vaultOf } from "./vault.ts"

/** How long after the first start of a version that encrypts secrets those that an older one left in files are encrypted. */
const FILES_AFTER = Duration.minutes(10)
/** When that first start was. It is in the database, so putting an older one back forgets it. */
const FIRST_START_KEY = "secrets.first-start"
/** Why the last try to encrypt them failed, while they aren't. */
const FILES_FAILED_KEY = "secrets.files-failed"

export interface Unreadable {
  readonly name: string
  /** How to enter it again. */
  readonly restore: string
  readonly why: string
}

export interface SecretsStatus {
  /** Why the key can't be used, or "". */
  readonly problem: string
  /** Encrypted, and can't be opened. */
  readonly unreadable: ReadonlyArray<Unreadable>
  /** The names of those stored as text. */
  readonly asText: ReadonlyArray<string>
  /** Whether any of those is in the database, and not in a file. */
  readonly databaseText: boolean
  /** Why the gateway couldn't encrypt those in files when it last tried, or "". */
  readonly filesFailed: string
  /** The files that may hold secrets and can't be read, and why. */
  readonly unread: ReadonlyArray<string>
  /** Whether the database's file may still hold the text of secrets that are encrypted now. */
  readonly oldText: boolean
  readonly encrypted: number
}

const strings = (v: unknown): Array<string> =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
const str = (v: unknown): string => (typeof v === "string" ? v : "")

const fileSecret = (s: SecretField & { readonly file: SecretFile; readonly doc: unknown }): RemovedSecret => {
  const id = str(s.owner?.["id"])
  switch (s.file) {
    case "ui-access.json":
      return removedSecret({
        kind: KIND_OIDC,
        id,
        label: str(s.owner?.["name"]),
        issuer: str(s.owner?.["issuer"]),
        clientId: str(s.owner?.["clientId"]),
        origins: isObject(s.doc) ? strings([s.doc["origin"]]) : []
      })
    case "email-delivery.json":
      return removedSecret({ kind: KIND_SMTP })
    case "credentials/auth-profiles.json":
      return removedSecret({
        kind: KIND_DOWNLOAD,
        id,
        origins: strings(s.owner?.["origins"]),
        headers: isObject(s.owner?.["headers"]) ? Object.keys(s.owner["headers"]).sort() : []
      })
  }
}

/** Reads every stored secret, and changes nothing. */
export const secretsStatus = Effect.fnUntraced(function* (rootDir: string, db: SecretDatabase | undefined) {
  const vault = db?.secrets ?? vaultOf(rootDir)
  const all: Array<{ readonly secret: RemovedSecret; readonly value: string; readonly context: Context }> = []
  if (db !== undefined) {
    for (const s of yield* secretColumns(db.sql)) all.push({ secret: columnSecret(s), ...s })
  }
  const { found: files, unread } = yield* secretsInFiles(rootDir)
  const unreadable = new Map<string, Unreadable>()
  const asText = new Set<string>()
  const inDatabase = all.length
  for (const s of files) all.push({ secret: fileSecret(s), ...s })
  let databaseText = false
  let encrypted = 0
  for (const [i, { secret, value, context }] of all.entries()) {
    const name = secretName(secret)
    if (!isSealed(value)) {
      asText.add(name)
      if (i < inDatabase) databaseText = true
      continue
    }
    encrypted++
    const why = yield* vault.problem(value, context)
    if (why !== undefined && !unreadable.has(name))
      unreadable.set(name, { name, restore: forRoot(putBackCommand(secret, false).command, rootDir), why: why.message })
  }
  const key = all.length === 0 ? undefined : yield* vault.check
  const status: SecretsStatus = {
    problem: key?.message ?? (databaseText ? (db?.unprotected ?? "") : ""),
    unreadable: [...unreadable.values()],
    asText: [...asText],
    databaseText,
    filesFailed: db === undefined ? "" : ((yield* setting(db.sql, FILES_FAILED_KEY)) ?? ""),
    unread: unread.map((f) => f.why),
    oldText: db !== undefined && (yield* oldTextLeft(db.sql)),
    encrypted
  }
  return status
})

export const secretsJson = (s: SecretsStatus) =>
  struct({
    encrypted: s.encrypted,
    asText: s.asText,
    oldText: s.oldText,
    unreadFiles: s.unread,
    problem: s.problem,
    unreadable: s.unreadable.map((u) => struct({ name: u.name, why: u.why, restore: u.restore }))
  })

/** What a person should know of a root's secrets, a line each; none when all is well. */
export const secretsNotices = (s: SecretsStatus): Array<string> => {
  const lines: Array<string> = []
  if (s.problem !== "") lines.push(s.problem)
  for (const u of s.unreadable) {
    const why = u.why === s.problem ? "" : ` ${u.why}`
    lines.push(`Can't be decrypted, so not used: ${u.name}.${why}`)
  }
  for (const why of s.unread) lines.push(`${why}, so whether it holds secrets isn't known.`)
  if (s.asText.length > 0) {
    const when = s.databaseText
      ? "The next start of the gateway does it."
      : s.filesFailed === ""
        ? `The gateway does it, ${Duration.toMinutes(FILES_AFTER)} minutes after its first start.`
        : `The gateway couldn't: ${s.filesFailed} While it runs, it tries again every hour.`
    lines.push(
      s.problem === ""
        ? `Not encrypted yet: ${s.asText.join(", ")}. ${when}`
        : `Not encrypted for that reason, and still stored as text: ${s.asText.join(", ")}.`
    )
  }
  if (s.oldText) {
    lines.push(
      "The database's files may still hold the old text of encrypted secrets, because another program had the database open. Close it, then run `local-base secrets status` again."
    )
  }
  return lines
}

const sentence = (s: string) => (/[.!?]$/.test(s) ? s : s + ".")

/** How long to wait yet, counted from the first start, so that restarting often doesn't put it off for ever. */
const filesWait = Effect.fnUntraced(function* (store: Store) {
  const now = yield* Clock.currentTimeMillis
  const first = Date.parse((yield* store.setting(FIRST_START_KEY)) ?? "")
  if (first <= now) return Duration.millis(Math.max(0, first + Duration.toMillis(FILES_AFTER) - now))
  yield* store.setSetting(FIRST_START_KEY, new Date(now).toISOString())
  return FILES_AFTER
})

/**
 * Encrypts the secrets in a root's files, a while after this version first started here. Until then they stay as the
 * version before wrote them, so an updater that puts that version back, with its database, finds what it can read.
 */
export const encryptFilesLater = (rootDir: string, store: Store) =>
  Effect.gen(function* () {
    yield* Effect.sleep(yield* Effect.orElseSucceed(filesWait(store), () => FILES_AFTER))
    yield* withOperation(rootDir, "encrypt stored secrets", encryptFiles(rootDir)).pipe(
      Effect.tapError((e) =>
        Effect.logWarning(
          "Could not encrypt the secrets in this root's files. The gateway tries again in an hour."
        ).pipe(
          Effect.annotateLogs({ event: "secrets.files-not-encrypted", error: e.message }),
          Effect.andThen(Effect.ignore(store.setSetting(FILES_FAILED_KEY, sentence(e.message))))
        )
      ),
      Effect.retry(Schedule.spaced("1 hour"))
    )
    yield* Effect.ignore(deleteSetting(store.sql, FILES_FAILED_KEY))
  })

/** Says in the log what is wrong with the stored secrets, for a gateway that starts without them. */
export const logSecrets = (rootDir: string, db: SecretDatabase) =>
  Effect.gen(function* () {
    const s = yield* secretsStatus(rootDir, db)
    if (s.problem === "" && s.unreadable.length === 0 && s.unread.length === 0) return
    yield* Effect.logWarning(
      "Some stored secrets aren't encrypted, or can't be used. " + secretsNotices(s).join(" ")
    ).pipe(
      Effect.annotateLogs({
        event: "secrets.unusable",
        unreadable: s.unreadable.map((u) => u.name),
        as_text: s.problem === "" ? [] : s.asText
      })
    )
  }).pipe(Effect.ignore)

/** Fails, saying why, if any secret can't be opened now but may be again: its key is there, or may be elsewhere. */
export const checkLost = Effect.fnUntraced(function* (rootDir: string, db: SecretDatabase) {
  for (const { value, context } of [...(yield* secretColumns(db.sql)), ...(yield* secretsInFiles(rootDir)).found]) {
    const problem = yield* db.secrets.problem(value, context)
    if (problem !== undefined && problem.lost === undefined) {
      return yield* new SecretKeyError({ message: `Nothing was deleted. ${problem.message}` })
    }
  }
})

/**
 * Removes the secrets that are lost, with the sign-in provider, email delivery or download profile that is no use
 * without its own. If one may still be opened, nothing is removed. `record` runs before anything is gone for good, so
 * that whatever stops this, no secret goes unrecorded. The caller holds the root's lease.
 */
export const forgetLost = Effect.fnUntraced(function* (
  rootDir: string,
  db: SecretDatabase,
  record: Effect.Effect<void> = Effect.void
) {
  yield* checkLost(rootDir, db)
  yield* transaction(
    db.sql,
    Effect.gen(function* () {
      for (const s of yield* secretColumns(db.sql))
        if ((yield* db.secrets.problem(s.value, s.context))?.lost !== undefined) yield* setSecretColumn(db.sql, s, "")
      yield* record
    })
  )
  yield* removeFromFiles(rootDir, db.secrets)
})
