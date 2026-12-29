// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Encrypting and opening the secrets of one root. `encryption.json` in the root says which key encrypts new
 * ones; each stored secret names the key that opens it.
 */
import { Effect, Result, Schema } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { environment } from "../conf/environment.ts"
import { writePrivateAtomicSync } from "../safefile/safefile.ts"
import { errorText } from "../shared/errors.ts"
import { marshal } from "../shared/json.ts"
import { jsonReader, text, whole } from "../shared/schema.ts"
import { type Context, isSealed, type Key, keyIdOf, seal, unseal } from "./envelope.ts"
import { RECORD_NAME } from "./record.ts"
import {
  createKey,
  discardKey,
  keyPath,
  keyPlace,
  publishOnce,
  readKey,
  SecretKeyError,
  unsuitable
} from "./keyfile.ts"

const readRecord = jsonReader(Schema.Struct({ version: whole, key: text }))

/** The id of the key that encrypts this root's secrets, or undefined before there is one. */
const recorded = (rootDir: string): Effect.Effect<string | undefined, SecretKeyError> =>
  Effect.try({
    try: () => {
      let body: string
      try {
        body = fs.readFileSync(join(rootDir, RECORD_NAME), "utf8")
      } catch (e) {
        if (e instanceof Error && "code" in e && e.code === "ENOENT") return undefined
        throw e
      }
      const r = readRecord(body)
      if (Result.isFailure(r) || r.success.version !== 1 || !/^[0-9a-f]{16}$/.test(r.success.key)) {
        throw new Error("it isn't in a form this version knows")
      }
      return r.success.key
    },
    catch: (e) =>
      new SecretKeyError({ message: `${join(rootDir, RECORD_NAME)} can't be read: ${errorText(e)}.`, lost: true })
  })

const recordText = (id: string) => marshal({ version: 1, key: id }) + "\n"

const record = <A>(rootDir: string, write: () => A) =>
  Effect.try({
    try: write,
    catch: (e) => new SecretKeyError({ message: `${join(rootDir, RECORD_NAME)} can't be written: ${errorText(e)}.` })
  })

/** Encrypts and opens stored secrets. */
export interface Vault {
  /** The secret in a stored value. One that can't be opened comes back still encrypted, so that saving it again loses nothing. */
  readonly open: (stored: string, context: Context) => Effect.Effect<string>
  /** What to store for a secret. "" and what is already encrypted stay as they are. */
  readonly seal: (value: string, context: Context) => Effect.Effect<string, SecretKeyError>
  /** Why an encrypted value doesn't open, or undefined if it does. */
  readonly problem: (stored: string, context: Context) => Effect.Effect<SecretKeyError | undefined>
  /** Why nothing can be encrypted, or undefined. It makes nothing. */
  readonly check: Effect.Effect<SecretKeyError | undefined>
  /**
   * Checks that the root's key is here, given everything encrypted in the root, and makes one if that is nothing
   * and there is something to encrypt. A key that anything still needs is never replaced.
   */
  readonly prepare: (sealed: ReadonlyArray<string>, needed: boolean) => Effect.Effect<void, SecretKeyError>
}

/** For a database that is being backed up or restored: secrets stay as they are in it. */
export const plain: Vault = {
  open: Effect.succeed,
  seal: Effect.succeed,
  problem: () => Effect.succeed(undefined),
  check: Effect.succeed(undefined),
  prepare: () => Effect.void
}

class RootVault implements Vault {
  private readonly keys = new Map<string, Key>()

  constructor(private readonly rootDir: string) {}

  /** The key with an id. A key that opened something is remembered, so its file is read once. */
  private keyWith(id: string): Effect.Effect<Key, SecretKeyError> {
    const known = this.keys.get(id)
    return known === undefined ? this.keyFrom(id) : Effect.succeed(known)
  }

  private keyFrom(id: string): Effect.Effect<Key, SecretKeyError> {
    const { keys } = this
    return Effect.gen(function* () {
      const place = yield* keyPlace
      const key = yield* readKey(place, id)
      if (key === undefined) {
        const own =
          place.mounted === "" ? ` If you keep it in a file of your own, set ${environment.secretsKeyFile.name}.` : ""
        return yield* new SecretKeyError({
          message: `The key to this root's stored secrets is missing: it should be at ${keyPath(place, id)}. Put it back.${own} If it is gone for good, run \`local-base secrets forget\`.`,
          lost: true
        })
      }
      keys.set(id, key)
      return key
    })
  }

  /** The key for new secrets, read again each time, since what it encrypts is no use without its file. */
  private current(): Effect.Effect<Key, SecretKeyError> {
    return Effect.flatMap(recorded(this.rootDir), (id) => (id === undefined ? this.first() : this.keyFrom(id)))
  }

  /** A root's first key: the mounted one, or a new one. */
  private first(): Effect.Effect<Key, SecretKeyError> {
    return Effect.gen({ self: this }, function* () {
      const place = yield* keyPlace
      const key = yield* this.unrecorded()
      // The key is on the disk before anything names it. The first process to write the record wins.
      if (yield* record(this.rootDir, () => publishOnce(this.path, recordText(key.id)))) return key
      const winner = yield* recorded(this.rootDir)
      if (winner !== key.id) discardKey(place, key)
      return yield* this.current()
    })
  }

  private unrecorded(): Effect.Effect<Key, SecretKeyError> {
    return Effect.gen({ self: this }, function* () {
      const place = yield* keyPlace
      return (yield* readKey(place, undefined)) ?? (yield* createKey(place, this.rootDir))
    })
  }

  private get path(): string {
    return join(this.rootDir, RECORD_NAME)
  }

  open(stored: string, context: Context): Effect.Effect<string> {
    return Effect.orElseSucceed(this.tryOpen(stored, context), () => stored)
  }

  problem(stored: string, context: Context): Effect.Effect<SecretKeyError | undefined> {
    return Effect.match(this.tryOpen(stored, context), { onFailure: (e) => e, onSuccess: () => undefined })
  }

  private tryOpen(stored: string, context: Context): Effect.Effect<string, SecretKeyError> {
    if (!isSealed(stored)) return Effect.succeed(stored)
    const id = keyIdOf(stored)
    if (id === undefined) {
      return Effect.fail(new SecretKeyError({ message: "It was encrypted by a newer LocalBase, or is damaged." }))
    }
    return Effect.gen({ self: this }, function* () {
      const key = yield* this.keyWith(id)
      const opened = yield* Effect.promise(() => unseal(key, stored, context))
      return opened ?? (yield* new SecretKeyError({ message: "It was changed, or moved from another place." }))
    })
  }

  seal(value: string, context: Context): Effect.Effect<string, SecretKeyError> {
    if (value === "" || isSealed(value)) return Effect.succeed(value)
    return Effect.flatMap(this.current(), (key) => Effect.promise(() => seal(key, value, context)))
  }

  readonly check: Effect.Effect<SecretKeyError | undefined> = Effect.gen({ self: this }, function* () {
    const id = yield* recorded(this.rootDir)
    if (id !== undefined) return yield* Effect.asVoid(this.keyFrom(id))
    const place = yield* keyPlace
    if ((yield* readKey(place, undefined)) !== undefined) return
    const bad = unsuitable(place, this.rootDir)
    if (bad !== undefined) return yield* bad
  }).pipe(Effect.match({ onFailure: (e) => e, onSuccess: () => undefined }))

  prepare(sealed: ReadonlyArray<string>, needed: boolean): Effect.Effect<void, SecretKeyError> {
    return Effect.gen({ self: this }, function* () {
      const had = yield* Effect.result(recorded(this.rootDir))
      if (sealed.length === 0 && !needed && Result.isSuccess(had) && had.success === undefined) return
      let problem: SecretKeyError | undefined
      if (Result.isFailure(had)) problem = had.failure
      else if (had.success !== undefined) {
        const key = yield* Effect.result(this.keyFrom(had.success))
        if (Result.isSuccess(key)) return
        problem = key.failure
        if (problem.lost !== true) return yield* problem
      } else if (sealed.length === 0) {
        yield* this.first()
        return
      }
      // The record or its key went, or the database came from elsewhere: go on with a key its secrets already have.
      for (const id of new Set(sealed.flatMap((value) => keyIdOf(value) ?? []))) {
        const key = yield* Effect.result(this.keyFrom(id))
        if (Result.isFailure(key)) problem ??= key.failure
        else return yield* this.replaceRecord(id)
      }
      if (sealed.length > 0)
        return yield* problem ?? new SecretKeyError({ message: "A newer LocalBase encrypted the stored secrets." })
      // Nothing is encrypted, so the key that is gone has nothing left to open, and another takes its place.
      yield* this.replaceRecord((yield* this.unrecorded()).id)
    })
  }

  private replaceRecord(id: string) {
    return record(this.rootDir, () => writePrivateAtomicSync(this.path, recordText(id)))
  }
}

/** What to store for a secret. One that didn't change stays as it is, which needs no key. */
export const sealChanged = Effect.fnUntraced(function* (vault: Vault, value: string, before: string, context: Context) {
  if (value === before || (before !== "" && (yield* vault.open(before, context)) === value)) return before
  return yield* vault.seal(value, context)
})

const canonical = (dir: string): string => {
  try {
    return fs.realpathSync.native(dir)
  } catch {
    return dir
  }
}

/** The file of the key that encrypts a root's secrets, or "" if there is none. */
export const keyFileOf = (rootDir: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    const id = yield* recorded(rootDir)
    const path = id === undefined ? "" : keyPath(yield* keyPlace, id)
    return fs.existsSync(path) ? path : ""
  }).pipe(Effect.orElseSucceed(() => ""))

export const vaultOf = (rootDir: string): Vault => new RootVault(canonical(rootDir))
