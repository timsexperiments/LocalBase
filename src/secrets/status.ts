// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which of a root's stored secrets are encrypted and can be opened, and giving up those that can't. Never a value. */
import { Effect } from "effect"
import { withOperation } from "../lease/lease.ts"
import { isObject } from "../shared/guards.ts"
import { struct } from "../shared/json.ts"
import { type SecretDatabase, secretColumns, setSecretColumn } from "../store/secrets.ts"
import { transaction } from "../store/transactions.ts"
import { type Context, isSealed } from "./envelope.ts"
import { encryptFiles, removeFromFiles, type SecretField, type SecretFile, secretsInFiles } from "./files.ts"
import {
  columnSecret,
  KIND_DOWNLOAD,
  KIND_OIDC,
  KIND_SMTP,
  putBackCommand,
  type RemovedSecret,
  removedSecret,
  secretName
} from "./putback.ts"
import { vaultOf } from "./vault.ts"

/** How long a gateway runs before it encrypts secrets that an older version left in files. */
export const FILES_AFTER = "10 minutes"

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
  readonly encrypted: number
}

const strings = (v: unknown): Array<string> =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
const str = (v: unknown): string => (typeof v === "string" ? v : "")

const fileSecret = (s: SecretField & { readonly file: SecretFile }): RemovedSecret => {
  const id = str(s.owner?.["id"])
  switch (s.file) {
    case "ui-access.json":
      return removedSecret({
        kind: KIND_OIDC,
        id,
        label: str(s.owner?.["name"]),
        issuer: str(s.owner?.["issuer"]),
        clientId: str(s.owner?.["clientId"])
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
  for (const s of yield* secretsInFiles(rootDir)) all.push({ secret: fileSecret(s), ...s })
  const unreadable = new Map<string, Unreadable>()
  const asText = new Set<string>()
  let encrypted = 0
  for (const { secret, value, context } of all) {
    const name = secretName(secret)
    if (!isSealed(value)) {
      asText.add(name)
      continue
    }
    encrypted++
    const why = yield* vault.problem(value, context)
    if (why !== undefined && !unreadable.has(name))
      unreadable.set(name, { name, restore: putBackCommand(secret, false).command, why: why.message })
  }
  const key = all.length === 0 ? undefined : yield* vault.check
  const status: SecretsStatus = {
    problem: key?.message ?? "",
    unreadable: [...unreadable.values()],
    asText: [...asText],
    encrypted
  }
  return status
})

export const secretsJson = (s: SecretsStatus) =>
  struct({
    encrypted: s.encrypted,
    asText: s.asText,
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
  if (s.asText.length > 0) {
    lines.push(
      s.problem === ""
        ? `Not encrypted yet: ${s.asText.join(", ")}. The gateway does it once it has run for ${FILES_AFTER}.`
        : `Stored as text, because there is no key to encrypt with: ${s.asText.join(", ")}.`
    )
  }
  return lines
}

/**
 * Encrypts the secrets in a root's files once the gateway has run for a while. Until then the files stay as the version before wrote them,
 * so an updater that puts that version back, with its database, finds the secrets it can read.
 */
export const encryptFilesLater = (rootDir: string) =>
  withOperation(rootDir, "encrypt stored secrets", encryptFiles(rootDir)).pipe(
    Effect.catch((e) =>
      Effect.logWarning("Could not encrypt the secrets in this root's files.").pipe(
        Effect.annotateLogs({ event: "secrets.files-not-encrypted", error: e.message })
      )
    ),
    Effect.delay(FILES_AFTER)
  )

/** Says in the log what is wrong with the stored secrets, for a gateway that starts without them. */
export const logSecrets = (rootDir: string, db: SecretDatabase) =>
  Effect.gen(function* () {
    const s = yield* secretsStatus(rootDir, db)
    if (s.problem === "" && s.unreadable.length === 0) return
    yield* Effect.logWarning("Some stored secrets can't be used. " + secretsNotices(s).join(" ")).pipe(
      Effect.annotateLogs({
        event: "secrets.unusable",
        unreadable: s.unreadable.map((u) => u.name),
        as_text: s.problem === "" ? [] : s.asText
      })
    )
  }).pipe(Effect.ignore)

/**
 * Removes the secrets that can't be opened, with the sign-in provider, email delivery or download profile that is
 * no use without its own, and lets the root have a new key if its own is gone. The caller holds the root's lease.
 */
export const forgetUnreadable = Effect.fnUntraced(function* (rootDir: string, db: SecretDatabase) {
  const { sql, secrets } = db
  yield* transaction(
    sql,
    Effect.gen(function* () {
      for (const s of yield* secretColumns(sql))
        if ((yield* secrets.problem(s.value, s.context)) !== undefined) yield* setSecretColumn(sql, s, "")
    })
  )
  yield* removeFromFiles(rootDir, secrets)
  const left = [...(yield* secretColumns(sql)), ...(yield* secretsInFiles(rootDir))]
  yield* secrets.prepare(
    left.flatMap(({ value }) => (isSealed(value) ? [value] : [])),
    false
  )
})
