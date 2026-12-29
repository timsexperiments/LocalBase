// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A backup encrypted with a password: a header of three lines of text, then the archive in parts, each
 * encrypted with AES-256-GCM. scrypt makes the key from the password, and the header says at what cost, so that
 * a later version can raise it and still open what this one wrote.
 *
 *   localbase encrypted backup
 *   {"format":"localbase.encrypted-backup/v1","kdf":{"name":"scrypt","N":131072,"r":8,"p":1,"salt":"…"},"check":"…"}
 *   <SHA-256 of the two lines above>
 *
 * The checksum finds a damaged header, and `check` a wrong password, so neither is taken for the other. Each part
 * authenticates the whole header, its own place and whether it is the last, so none can be changed, moved,
 * repeated or cut off.
 */
import { Effect, Redacted, Result, Schema } from "effect"
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto"
import { jsonReader, text, whole } from "../shared/schema.ts"
import { type BackupError, failure, messageOf, type Refused, refuse } from "./errors.ts"
import { ArchiveError, fileSource, type Source, type Transform } from "./tar.ts"

const MAGIC = "localbase encrypted backup\n"
const FORMAT = "localbase.encrypted-backup/v1"
const NEWER = /^localbase\.encrypted-backup\/v[0-9]+$/
const MAX_HEADER_BYTES = 4096
const CHECKSUM_BYTES = 64

const PART_BYTES = 1 << 16
const TAG_BYTES = 16
const KEY_BYTES = 32
const CHECK_BYTES = 16
const SALT_BYTES = 16

/** What making a key from a password costs: 128·N·r bytes of memory, and time in proportion to N·r·p. */
export interface Cost {
  readonly N: number
  readonly r: number
  readonly p: number
}

/** 128 MiB, and between a fraction of a second and a few seconds. */
export const COST: Cost = { N: 1 << 17, r: 8, p: 1 }

// A file can ask for no more than this, so that opening one can't use up a computer.
const MAX_MEMORY_BYTES = 2 ** 30
/** With this r the memory is what N says. Any other is no file of LocalBase's. */
const R = 8
const MAX_P = 4

const HeaderSchema = Schema.Struct({
  format: text,
  kdf: Schema.Struct({ name: text, N: whole, r: whole, p: whole, salt: text }),
  check: text
})
const readFormat = jsonReader(Schema.Struct({ format: text }))
const decodeHeader = jsonReader(HeaderSchema, { unknownKeys: "refuse" })

export type Password = Redacted.Redacted<string>

export const MIN_PASSWORD = 8
const MAX_PASSWORD = 1024

/** What is wrong with a password for a new backup, or "". */
export const passwordProblem = (password: string): string => {
  const length = [...password].length
  if (length < MIN_PASSWORD) return `The password needs at least ${MIN_PASSWORD} characters.`
  return length > MAX_PASSWORD ? `The password can have at most ${MAX_PASSWORD} characters.` : ""
}

interface Keys {
  readonly key: Buffer
  /** Shows whether the password is right. It says nothing about the key. */
  readonly check: Buffer
}

/** Keyboards of different systems write an accented letter differently. NFC makes them the same password. */
const derive = (password: Password, salt: Uint8Array, cost: Cost): Effect.Effect<Keys, BackupError> =>
  Effect.callback((resume) => {
    const options = { ...cost, maxmem: 2 * 128 * cost.N * cost.r + 128 * cost.r * cost.p }
    const failed = (e: unknown) =>
      failure(
        `The key couldn't be made from the password. That takes ${(128 * cost.N * cost.r) >> 20} MiB of memory. (${messageOf(e)})`,
        e
      )
    try {
      scrypt(Redacted.value(password).normalize("NFC"), salt, KEY_BYTES + CHECK_BYTES, options, (e, out) =>
        resume(
          e
            ? Effect.fail(failed(e))
            : Effect.succeed({ key: out.subarray(0, KEY_BYTES), check: out.subarray(KEY_BYTES) })
        )
      )
    } catch (e) {
      resume(Effect.fail(failed(e)))
    }
  })

/** A file has one key of its own, so counting the parts never uses a nonce twice. */
const nonceOf = (part: number, last: boolean): Buffer => {
  const nonce = Buffer.alloc(12)
  nonce.writeUInt32BE(part, 7)
  nonce[11] = last ? 1 : 0
  return nonce
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

/** What an archive goes through on its way to an encrypted file. */
export const encrypting = (password: Password, cost: Cost = COST): Effect.Effect<Transform, BackupError> =>
  Effect.gen(function* () {
    const salt = randomBytes(SALT_BYTES)
    const { key, check } = yield* derive(password, salt, cost)
    const kdf = { name: "scrypt", N: cost.N, r: cost.r, p: cost.p, salt: salt.toString("base64") }
    const lines = MAGIC + JSON.stringify({ format: FORMAT, kdf, check: check.toString("base64") }) + "\n"
    const header = Buffer.from(lines + sha256(lines) + "\n")
    let part = 0
    let held = Buffer.alloc(0)
    const seal = (plain: Uint8Array, last: boolean): Buffer => {
      const c = createCipheriv("aes-256-gcm", key, nonceOf(part++, last))
      c.setAAD(header)
      return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()])
    }
    return {
      start: () => header,
      push: (b) => {
        held = Buffer.concat([held, b])
        const out: Array<Buffer> = []
        // A full part is held until more follows, since the last one is marked.
        while (held.length > PART_BYTES) {
          out.push(seal(held.subarray(0, PART_BYTES), false))
          held = held.subarray(PART_BYTES)
        }
        return Buffer.concat(out)
      },
      end: () => seal(held, true)
    }
  })

const damagedHeader = () =>
  refuse("The backup is damaged: its first lines, which say how to open it, aren't as they were written.")
const damagedPart = () =>
  new ArchiveError("the password is right, but part of the file isn't as it was written, or is missing")

/** Whether a file is an encrypted backup, by how it starts. */
export const isEncrypted = (file: Source): boolean =>
  Buffer.from(file.read(MAGIC.length, 0)).toString("latin1") === MAGIC

const isGzip = (file: Source): boolean => Buffer.from(file.read(2, 0)).toString("hex") === "1f8b"

export interface Locked {
  readonly file: Source
  readonly header: Buffer
  readonly salt: Buffer
  readonly cost: Cost
  readonly check: Buffer
}

/** Reads an encrypted backup's header, which says what opens it. */
export const readLocked = (file: Source): Effect.Effect<Locked, Refused> =>
  Effect.gen(function* () {
    const start = Buffer.from(file.read(MAX_HEADER_BYTES, 0))
    const end = start.indexOf("\n", MAGIC.length)
    const header = start.subarray(0, end + 1 + CHECKSUM_BYTES + 1)
    const lines = header.subarray(0, end + 1).toString("latin1")
    if (end < 0 || header.subarray(end + 1).toString("latin1") !== sha256(lines) + "\n") return yield* damagedHeader()
    const json = header.subarray(MAGIC.length, end)
    const probe = readFormat(json)
    if (Result.isFailure(probe)) return yield* damagedHeader()
    const { format } = probe.success
    if (format !== FORMAT && NEWER.test(format)) {
      return yield* refuse(
        "This backup is encrypted in the format %s, and this version reads %s. Upgrade LocalBase to restore it.",
        format,
        FORMAT
      )
    }
    const h = decodeHeader(json)
    if (format !== FORMAT || Result.isFailure(h)) return yield* damagedHeader()
    const { name, N, r, p, salt } = h.success.kdf
    const check = Buffer.from(h.success.check, "base64")
    const sane = N > 1 && Number.isInteger(Math.log2(N)) && r > 0 && p > 0
    if (name !== "scrypt" || !sane || check.length !== CHECK_BYTES) return yield* damagedHeader()
    if (r !== R || 128 * N * r > MAX_MEMORY_BYTES || p > MAX_P) {
      return yield* refuse(
        "Opening this backup would take more memory or time than LocalBase allows, so it isn't one LocalBase made."
      )
    }
    return { file, header, salt: Buffer.from(salt, "base64"), cost: { N, r, p }, check }
  })

/** An encrypted backup's archive. Every part is checked as it is read, and open checks one by itself. */
export interface Unlocked {
  readonly archive: Source
  readonly parts: number
  readonly open: (part: number) => Uint8Array
}

/** Opens a backup, or gives undefined if this isn't its password. */
export const unlock = (locked: Locked, password: Password): Effect.Effect<Unlocked | undefined, BackupError> =>
  Effect.gen(function* () {
    const { key, check } = yield* derive(password, locked.salt, locked.cost)
    return timingSafeEqual(check, locked.check) ? decrypting(locked, key) : undefined
  })

const decrypting = ({ file, header }: Locked, key: Buffer): Unlocked => {
  const body = file.size() - header.length
  const parts = Math.max(1, Math.ceil(body / (PART_BYTES + TAG_BYTES)))
  const size = Math.max(0, body - parts * TAG_BYTES)
  let at = -1
  let open: Uint8Array = new Uint8Array(0)
  const openPart = (n: number): Uint8Array => {
    if (n === at) return open
    const sealed = file.read(PART_BYTES + TAG_BYTES, header.length + n * (PART_BYTES + TAG_BYTES))
    if (sealed.length < TAG_BYTES) throw damagedPart()
    const d = createDecipheriv("aes-256-gcm", key, nonceOf(n, n === parts - 1))
    d.setAAD(header)
    d.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES))
    try {
      open = Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG_BYTES)), d.final()])
    } catch {
      throw damagedPart()
    }
    at = n
    return open
  }
  const read = (length: number, position: number): Uint8Array => {
    const out: Array<Uint8Array> = []
    let left = Math.min(length, size - position)
    while (left > 0) {
      const from = position % PART_BYTES
      const got = openPart(Math.floor(position / PART_BYTES)).subarray(from, from + left)
      if (got.length === 0) throw damagedPart()
      out.push(got)
      position += got.length
      left -= got.length
    }
    return new Uint8Array(Buffer.concat(out))
  }
  return { archive: { size: () => size, read }, parts, open: openPart }
}

/** Opens every part once and keeps none, so that nothing is written from a file that is damaged further on. */
const verify = ({ parts, open }: Unlocked): Effect.Effect<void, Refused> =>
  Effect.gen(function* () {
    for (let n = 0; n < parts; n++) {
      yield* Effect.try({ try: () => open(n), catch: (e) => refuse("The backup is damaged: %v", e) })
      // So that Ctrl-C is heard.
      if (n % 64 === 63) yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)))
    }
  })

/**
 * Where a restore gets a password. ask gives undefined when there is none and nobody to ask; tries is how many
 * times it can answer.
 */
export interface PasswordSource<E = unknown> {
  readonly ask: (again: boolean) => Effect.Effect<Password | undefined, E>
  readonly tries: number
  /** A password was given beforehand, so a file that isn't encrypted isn't the one that was meant. */
  readonly expected: boolean
}

export const NO_PASSWORD: PasswordSource<never> = { ask: () => Effect.succeed(undefined), tries: 1, expected: false }

/** A backup's archive, opened with its password and checked to its end if it is encrypted. */
export const openArchive = <E>(
  fd: number,
  passwords: PasswordSource<E>
): Effect.Effect<{ readonly archive: Source; readonly encrypted: boolean }, Refused | BackupError | E> =>
  Effect.gen(function* () {
    const file = fileSource(fd)
    const encrypted = yield* Effect.try({ try: () => isEncrypted(file), catch: (e) => failure(messageOf(e), e) })
    if (!encrypted) {
      if (passwords.expected) {
        if (!isGzip(file)) {
          return yield* refuse(
            "This is not a LocalBase backup, or its beginning is damaged or missing. Check that it is the file you meant."
          )
        }
        return yield* refuse(
          "This backup isn't encrypted, although you gave a password. If you expected an encrypted one, someone may have put another in its place. If you know this one, restore it without the password."
        )
      }
      return { archive: file, encrypted }
    }
    const locked = yield* readLocked(file)
    for (let n = 0; n < passwords.tries; n++) {
      const password = yield* passwords.ask(n > 0)
      if (password === undefined) {
        return yield* refuse(
          "This backup is encrypted. Run this at a terminal to be asked for its password, or give a file that holds it: --password-file <file>"
        )
      }
      const unlocked = yield* unlock(locked, password)
      if (unlocked === undefined) continue
      yield* verify(unlocked)
      return { archive: unlocked.archive, encrypted }
    }
    return yield* refuse("That isn't the password of this backup. Nothing was changed.")
  })
