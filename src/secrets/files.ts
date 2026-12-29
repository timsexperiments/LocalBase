// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The secrets in a root's settings files: where each is, and reading and writing them encrypted. */
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { FileSystemError, readOwnedRegular, writePrivateChecked } from "../safefile/safefile.ts"
import { isObject } from "../shared/guards.ts"
import { marshalIndent } from "../shared/json.ts"
import { type Context, isSealed, PREFIX } from "./envelope.ts"
import { SecretKeyError } from "./keyfile.ts"
import { sealChanged, type Vault, vaultOf } from "./vault.ts"

type Fields = Record<string, unknown>

/** One secret in a file's JSON: the object and the key that hold it. */
export interface SecretField {
  readonly holder: Fields
  readonly key: string
  readonly value: string
  readonly context: Context
  /** The sign-in provider or download profile it is part of, or undefined for the SMTP password. */
  readonly owner: Fields | undefined
}

const field = (holder: unknown, key: string, context: Context, owner?: Fields): ReadonlyArray<SecretField> => {
  if (!isObject(holder)) return []
  const value = holder[key]
  return typeof value === "string" && value !== "" ? [{ holder, key, value, context, owner }] : []
}

const objects = (v: unknown): ReadonlyArray<Fields> => (Array.isArray(v) ? v.filter(isObject) : [])
const get = (v: unknown, key: string): unknown => (isObject(v) ? v[key] : undefined)

/** The secrets in each file that has any, by the file's path in the root. */
export const SECRET_FILES = {
  "ui-access.json": (doc: unknown) =>
    objects(get(get(doc, "provider"), "registrations")).flatMap((r) =>
      field(r["clientAuthentication"], "clientSecret", ["ui-access", "client-secret", String(r["id"])], r)
    ),
  "email-delivery.json": (doc: unknown) =>
    field(get(doc, "authentication"), "password", ["email-delivery", "password"]),
  "credentials/auth-profiles.json": (doc: unknown) =>
    objects(get(doc, "profiles")).flatMap((p) =>
      isObject(p["headers"])
        ? Object.keys(p["headers"]).flatMap((name) =>
            field(p["headers"], name, ["auth-profiles", "header", String(p["id"]), name], p)
          )
        : []
    )
} satisfies Record<string, (doc: unknown) => ReadonlyArray<SecretField>>

export type SecretFile = keyof typeof SECRET_FILES
export const SECRET_FILE_NAMES = Object.keys(SECRET_FILES) as ReadonlyArray<SecretFile>

/** A copy of a file's JSON with each secret replaced. */
const mapped = <A, E>(file: SecretFile, doc: A, f: (s: SecretField) => Effect.Effect<string, E>) =>
  Effect.gen(function* () {
    const copy = structuredClone(doc)
    for (const s of SECRET_FILES[file](copy)) s.holder[s.key] = yield* f(s)
    return copy
  })

/** A file's JSON, or undefined if it isn't there or isn't JSON: what reads it for use says so. */
export const readSecretFile = (rootDir: string, file: SecretFile): Effect.Effect<unknown> =>
  readOwnedRegular(join(rootDir, file)).pipe(
    Effect.map((body): unknown => JSON.parse(new TextDecoder().decode(body))),
    Effect.catchCause(() => Effect.succeed(undefined))
  )

export const openFields = <A>(vault: Vault, file: SecretFile, doc: A): Effect.Effect<A> =>
  mapped(file, doc, (s) => vault.open(s.value, s.context))

/** What a file says, with its secrets opened. One that can't be opened stays encrypted. */
export const openSecrets = <A>(rootDir: string, file: SecretFile, doc: A) => openFields(vaultOf(rootDir), file, doc)

/** What a file should say, with its secrets encrypted. One that didn't change stays as it is there. */
export const sealSecrets = Effect.fnUntraced(function* <A>(rootDir: string, file: SecretFile, doc: A) {
  const vault = vaultOf(rootDir, file)
  const before = new Map<string, string>()
  for (const s of SECRET_FILES[file](yield* readSecretFile(rootDir, file))) before.set(s.context.join("\0"), s.value)
  return yield* mapped(file, doc, (s) => sealChanged(vault, s.value, before.get(s.context.join("\0")) ?? "", s.context))
})

/** A file that is there and can't be read, or isn't JSON. */
interface Unread {
  readonly file: SecretFile
  readonly why: string
  /** Whether it may hold encrypted secrets: they show in its text even when it isn't JSON. */
  readonly maySeal: boolean
}

const unreadable = (rootDir: string, file: SecretFile): Effect.Effect<Unread | undefined> => {
  const path = join(rootDir, file)
  return readOwnedRegular(path).pipe(
    Effect.map((body) => {
      const text = new TextDecoder().decode(body)
      try {
        JSON.parse(text)
        return undefined
      } catch {
        return { file, why: `${path} isn't valid JSON`, maySeal: text.includes(PREFIX) }
      }
    }),
    Effect.catch((e) =>
      Effect.succeed(
        "code" in e && e.code === "ENOENT"
          ? undefined
          : { file, why: `${path} can't be read (${e.message})`, maySeal: true }
      )
    )
  )
}

/** The secrets in a root's files, and the files that couldn't be read for them. */
export const secretsInFiles = Effect.fnUntraced(function* (rootDir: string) {
  const found: Array<SecretField & { readonly file: SecretFile; readonly doc: unknown }> = []
  const unread: Array<Unread> = []
  for (const file of SECRET_FILE_NAMES) {
    const bad = yield* unreadable(rootDir, file)
    if (bad !== undefined) unread.push(bad)
    else {
      const doc = yield* readSecretFile(rootDir, file)
      for (const s of SECRET_FILES[file](doc)) found.push({ ...s, file, doc })
    }
  }
  return { found, unread }
})

const write = (rootDir: string, file: SecretFile, doc: unknown) =>
  writePrivateChecked(join(rootDir, file), marshalIndent(doc) + "\n")

/** Encrypts the secrets that a root's files still hold as text, each file in one step. One that fails doesn't stop the others. The caller holds the root's lease. */
export const encryptFiles = Effect.fnUntraced(function* (rootDir: string) {
  const vault = vaultOf(rootDir)
  yield* Effect.validate(
    SECRET_FILE_NAMES,
    Effect.fnUntraced(function* (file) {
      const bad = yield* unreadable(rootDir, file)
      if (bad !== undefined) return yield* new SecretKeyError({ message: bad.why })
      const doc = yield* readSecretFile(rootDir, file)
      if (SECRET_FILES[file](doc).every((s) => isSealed(s.value))) return
      yield* write(rootDir, file, yield* mapped(file, doc, (s) => vault.seal(s.value, s.context)))
    }),
    { discard: true }
  ).pipe(Effect.mapError((all) => all[0]))
})

/** Removes what is no use without a secret that can't be opened: the sign-in provider, profile or email delivery. */
export const removeFromFiles = Effect.fnUntraced(function* (rootDir: string, vault: Vault) {
  for (const file of SECRET_FILE_NAMES) {
    const doc = yield* readSecretFile(rootDir, file)
    const gone = new Set<Fields | undefined>()
    for (const s of SECRET_FILES[file](doc))
      if ((yield* vault.problem(s.value, s.context))?.lost !== undefined) gone.add(s.owner)
    if (gone.size === 0 || !isObject(doc)) continue
    const stays = (v: unknown) => objects(v).filter((x) => !gone.has(x))
    const providers = stays(get(doc["provider"], "registrations"))
    if (file === "credentials/auth-profiles.json") {
      yield* write(rootDir, file, { ...doc, profiles: stays(doc["profiles"]) })
    } else if (file === "ui-access.json" && isObject(doc["provider"]) && providers.length > 0) {
      yield* write(rootDir, file, { ...doc, provider: { ...doc["provider"], registrations: providers } })
    } else {
      yield* Effect.try({
        try: () => fs.rmSync(join(rootDir, file), { force: true }),
        catch: (e) => FileSystemError.from(join(rootDir, file), e)
      })
    }
  }
})
