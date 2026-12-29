// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Encrypting and opening the secrets of one root. `encryption.json` in the root says which key encrypts new
 * ones; each stored secret names the key that opens it.
 */
import { Effect, Result, Schema } from "effect"
import * as fs from "node:fs"
import { isAbsolute, join } from "node:path"
import { environment } from "../conf/environment.ts"
import { writePrivateAtomicSync } from "../safefile/safefile.ts"
import { errorText } from "../shared/errors.ts"
import { marshal } from "../shared/json.ts"
import { jsonReader, text, whole } from "../shared/schema.ts"
import { olderGateway } from "../root/lock.ts"
import { printable } from "../termsafe/termsafe.ts"
import type { SecretFile } from "./files.ts"
import { sealedInRoot } from "./found.ts"
import { type Context, isSealed, type Key, keyIdOf, seal, SEALED_NOW, unseal } from "./envelope.ts"
import { RECORD_NAME } from "./record.ts"
import {
  type Place,
  brokenLink,
  createKey,
  discardKey,
  keyPath,
  keyPlace,
  publishOnce,
  readKey,
  SecretKeyError,
  unsuitable
} from "./keyfile.ts"

const readRecord = jsonReader(Schema.Struct({ version: whole, key: text, path: text }))

interface Recorded {
  /** The id of the key that encrypts new secrets. */
  readonly id: string
  /** Where its file was. It is only ever shown: whoever can write the root could name any file. */
  readonly path: string
}

/** What encryption.json says, or undefined before a root has a key. */
const recorded = (rootDir: string): Effect.Effect<Recorded | undefined, SecretKeyError> =>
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
      return { id: r.success.key, path: r.success.path }
    },
    catch: (e) =>
      new SecretKeyError({ message: `${join(rootDir, RECORD_NAME)} can't be read: ${errorText(e)}.`, lost: "wrong" })
  })

const recordText = ({ id, path }: Recorded) => marshal({ version: 1, key: id, path }) + "\n"

/** Whether a file is there: "unknown" when this user may not look, or a link to it leads nowhere now. */
const presence = (path: string): "there" | "gone" | "unknown" => {
  try {
    fs.statSync(path)
    return "there"
  } catch (e) {
    const none = e instanceof Error && "code" in e && (e.code === "ENOENT" || e.code === "ENOTDIR")
    return none && brokenLink(path) === undefined ? "gone" : "unknown"
  }
}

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
  /** Makes sure there is a key for new secrets. */
  readonly ready: Effect.Effect<void, SecretKeyError>
}

/** For a database that is being backed up or restored: secrets stay as they are in it. */
export const plain: Vault = {
  open: Effect.succeed,
  seal: Effect.succeed,
  problem: () => Effect.succeed(undefined),
  check: Effect.succeed(undefined),
  ready: Effect.void
}

class RootVault implements Vault {
  private readonly keys = new Map<string, Key>()

  constructor(
    private readonly rootDir: string,
    private readonly replacing: SecretFile | undefined
  ) {}

  /** The key with an id. A key that opened something is remembered, so its file is read once. */
  private keyWith(id: string): Effect.Effect<Key, SecretKeyError> {
    const known = this.keys.get(id)
    return known === undefined ? this.keyFrom(id) : Effect.succeed(known)
  }

  private keyFrom(id: string): Effect.Effect<Key, SecretKeyError> {
    return Effect.gen({ self: this }, function* () {
      const place = yield* keyPlace
      const read = yield* Effect.result(readKey(place, id))
      if (Result.isSuccess(read) && read.success !== undefined) {
        this.keys.set(id, read.success)
        return read.success
      }
      const wrong = Result.isFailure(read) ? read.failure : undefined
      if (wrong !== undefined && wrong.lost === undefined) return yield* wrong
      return yield* yield* this.notHere(place, id, wrong)
    })
  }

  /** Why a key isn't where this process looks. It is lost only if it isn't where it was last seen either. */
  private notHere(place: Place, id: string, wrong: SecretKeyError | undefined): Effect.Effect<SecretKeyError> {
    return Effect.gen({ self: this }, function* () {
      const variable = environment.secretsKeyFile.name
      const expected = keyPath(place, id)
      const record = yield* Effect.orElseSucceed(recorded(this.rootDir), () => undefined)
      const last = record?.id === id && isAbsolute(record.path) && record.path !== expected ? record.path : ""
      const seen = last === "" ? "gone" : presence(last)
      if (seen !== "gone") {
        return new SecretKeyError({
          message: `The key to this root's stored secrets ${seen === "there" ? "is" : "may still be"} at ${printable(last)}, but this command looks for it at ${expected}. Run it as the same user with the same HOME, or set ${variable} to the key's file.`
        })
      }
      if (wrong !== undefined) return wrong
      const was = last === "" ? "" : ` It was at ${printable(last)}, and isn't there now either.`
      const elsewhere =
        place.mounted === ""
          ? ` With a different HOME, or as another user, LocalBase looks in another place, so check that first. If you keep it in a file of your own, set ${variable}.`
          : ""
      return new SecretKeyError({
        message: `The key to this root's stored secrets is missing: it should be at ${expected}.${was}${elsewhere} If it is gone for good, run \`local-base secrets forget\`.`,
        lost: "missing"
      })
    })
  }

  /**
   * The key for new secrets, or undefined if the root may have a new one. That is when nothing in the database or the
   * files is encrypted, whatever became of the key it had, and only then: this is the one place that decides it. The
   * key is read again each time, since what it encrypts is no use without its file.
   */
  private pick(): Effect.Effect<Key | undefined, SecretKeyError> {
    return Effect.gen({ self: this }, function* () {
      const older = olderGateway(this.rootDir)
      if (older !== undefined) {
        return yield* new SecretKeyError({
          message: `The gateway running here (process ${older}) is an older version, which can't read encrypted secrets, so none are encrypted or saved until it restarts. Run: local-base restart. If you started it with \`serve\`, stop it there and start it again.`
        })
      }
      const record = yield* Effect.result(recorded(this.rootDir))
      let problem: SecretKeyError | undefined
      if (Result.isFailure(record)) problem = record.failure
      else if (record.success !== undefined) {
        const key = yield* Effect.result(this.keyFrom(record.success.id))
        if (Result.isSuccess(key)) return key.success
        problem = key.failure
      }
      // The record or its key went, or the database came from elsewhere: go on with a key its secrets already have.
      const sealed = yield* sealedInRoot(this.rootDir, this.replacing)
      if (sealed.length === 0) return undefined
      if (problem !== undefined && problem.lost === undefined) return yield* problem
      for (const id of new Set(sealed.flatMap((value) => keyIdOf(value) ?? []))) {
        const key = yield* Effect.result(this.keyFrom(id))
        if (Result.isSuccess(key)) return key.success
        problem ??= key.failure
      }
      return yield* problem ?? new SecretKeyError({ message: "A newer LocalBase encrypted the stored secrets." })
    })
  }

  /** The key for new secrets, made if the root may have a new one. */
  private current(): Effect.Effect<Key, SecretKeyError> {
    return Effect.gen({ self: this }, function* () {
      const place = yield* keyPlace
      const had = yield* Effect.orElseSucceed(recorded(this.rootDir), () => ({ id: "", path: "" }))
      const known = yield* this.pick()
      const key = known ?? (yield* readKey(place, undefined)) ?? (yield* createKey(place, this.rootDir))
      const next = { id: key.id, path: keyPath(place, key.id) }
      if (had?.id === next.id && had.path === next.path) return key
      const path = join(this.rootDir, RECORD_NAME)
      const discard = Effect.gen({ self: this }, function* () {
        const now = yield* recorded(this.rootDir)
        if (known === undefined && now?.id !== key.id) discardKey(place, key)
      })
      // The key is on the disk before anything names it. The first process to write the record wins.
      const written = record(this.rootDir, () => {
        if (had === undefined) return publishOnce(path, recordText(next))
        writePrivateAtomicSync(path, recordText(next))
        return true
      }).pipe(Effect.tapError(() => Effect.ignore(discard)))
      if (yield* written) return key
      yield* discard
      return yield* this.current()
    })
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
      return Effect.fail(
        stored.startsWith(SEALED_NOW)
          ? new SecretKeyError({ message: "It is damaged.", lost: "damaged" })
          : new SecretKeyError({ message: "It was encrypted by a newer LocalBase." })
      )
    }
    return Effect.gen({ self: this }, function* () {
      const key = yield* this.keyWith(id)
      const opened = yield* Effect.promise(() => unseal(key, stored, context))
      return (
        opened ??
        (yield* new SecretKeyError({ message: "It was changed, or moved from another place.", lost: "damaged" }))
      )
    })
  }

  seal(value: string, context: Context): Effect.Effect<string, SecretKeyError> {
    if (value === "" || isSealed(value)) return Effect.succeed(value)
    return Effect.flatMap(this.current(), (key) => Effect.promise(() => seal(key, value, context)))
  }

  readonly check: Effect.Effect<SecretKeyError | undefined> = Effect.gen({ self: this }, function* () {
    if ((yield* this.pick()) !== undefined) return
    const place = yield* keyPlace
    if ((yield* readKey(place, undefined)) !== undefined) return
    const bad = unsuitable(place, this.rootDir)
    if (bad !== undefined) return yield* bad
  }).pipe(Effect.match({ onFailure: (e) => e, onSuccess: () => undefined }))

  readonly ready: Effect.Effect<void, SecretKeyError> = Effect.suspend(() => Effect.asVoid(this.current()))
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
    const record = yield* recorded(rootDir)
    const path = record === undefined ? "" : keyPath(yield* keyPlace, record.id)
    return fs.existsSync(path) ? path : ""
  }).pipe(Effect.orElseSucceed(() => ""))

/** Encrypts and opens the secrets of a root, for a save of the whole file `replacing` if one is named. */
export const vaultOf = (rootDir: string, replacing?: SecretFile): Vault => new RootVault(canonical(rootDir), replacing)
