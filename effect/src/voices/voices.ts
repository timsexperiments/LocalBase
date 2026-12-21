// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Custom speech voice profiles (internal/voices): a consented reference recording under
 * `<root>/voices`, addressed only by a server-issued id, and its `tts_custom_voices` row (the TS voice
 * store, #366).
 */
import { Data, Effect, Result, Semaphore } from "effect"
import type { SqlClient } from "effect/sql"
import { createHash, randomBytes } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import type * as Store from "../store/store.ts"
import { normalizeAudio } from "./audio.ts"
import { LIMIT, VoiceError, voiceError } from "./error.ts"

export { normalizeAudio, type Normalized, toFixed1 } from "./audio.ts"
export * from "./error.ts"

export const CONSENT_STATEMENT_ID = "voice-consent-v1"
export const CONSENT_STATEMENT =
  "I have the right to use this voice: it is my own, or its speaker has given permission for it to be cloned here."

/** The voice names catalog runtimes provide; never usable as custom names. */
export const BUILT_IN: ReadonlyArray<string> = ["default", "harbor", "willow", "af_heart", "af_bella"]

/** Matches custom voice ids. */
export const ID_PATTERN = /^voice-[0-9a-f]{12}$/

const notFound = (): VoiceError => voiceError("voice_not_found", "Voice not found.")
const nameTaken = (): VoiceError => voiceError("voice_name_taken", "Another voice already uses that name.")

/** A file under the voice directory that could not be read, written or removed. */
export class VoiceFileError extends Data.TaggedError("VoiceFileError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

const fileError = (cause: unknown): VoiceFileError =>
  new VoiceFileError({ message: cause instanceof Error ? cause.message : String(cause), cause })

/** A stored profile, in the TS response field order. createdBy is there only for callers that can manage voices. */
export interface Voice {
  readonly id: string
  readonly name: string
  readonly durationMs: number
  readonly sizeBytes: number
  readonly sha256: string
  readonly createdAt: string
  readonly consent: { readonly statement: string; readonly attestedAt: string }
  readonly createdBy?: string
}

/** The profile without its creator (Go's Voice.Public). */
export const publicVoice = (v: Voice): Voice => {
  const { createdBy: _, ...rest } = v
  return rest
}

const makeVoice = (v: Omit<Voice, "createdBy" | "consent">, attestedAt: string, createdBy: string): Voice => ({
  ...v,
  consent: { statement: CONSENT_STATEMENT_ID, attestedAt },
  // Go's `json:"createdBy,omitempty"`.
  ...(createdBy === "" ? {} : { createdBy })
})

/**
 * The TS name schema: NFC, trimmed, inner whitespace collapsed, 1–48 UTF-16 units, no control or
 * format characters, not a built-in voice name and not shaped like a voice id. The failure is the
 * first failing rule's message.
 */
export const parseName = (input: string): Result.Result<string, VoiceError> => {
  const name = input
    .normalize("NFC")
    .split(/\s+/)
    .filter((s) => s !== "")
    .join(" ")
  const fail = (message: string) => Result.fail(voiceError("invalid_voice_name", message))
  if (name === "") return fail("Voice name is required.")
  if (name.length > 48) return fail("Voice name must be at most 48 characters.")
  if (/[\p{Cc}\p{Cf}]/u.test(name)) return fail("Voice name cannot contain control characters.")
  if (BUILT_IN.includes(nameKey(name))) return fail("That name belongs to a built-in voice.")
  if (ID_PATTERN.test(name)) return fail("Voice name cannot look like a voice id.")
  return Result.succeed(name)
}

/** The uniqueness key: NFKC, then toLowerCase. */
export const nameKey = (name: string): string => name.normalize("NFKC").toLowerCase()

/** The private directory of reference clips; never served directly. */
export const dir = (rootDir: string): string => join(rootDir, "voices")

/** A reference path, built from a validated id only, never user text. */
export const path = (rootDir: string, id: string): string | undefined =>
  ID_PATTERN.test(id) ? join(dir(rootDir), `${id}.wav`) : undefined

const sha256Hex = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex")

const randomHex = (n: number): string => randomBytes(n).toString("hex")

interface Row {
  readonly id: string
  readonly name: string
  readonly duration_ms: number
  readonly size_bytes: number
  readonly sha256: string
  readonly created_at: string
  readonly created_by: string
  readonly consent_attested_at: string
}

const fromRow = (r: Row): Voice =>
  makeVoice(
    {
      id: r.id,
      name: r.name,
      durationMs: Number(r.duration_ms),
      sizeBytes: Number(r.size_bytes),
      sha256: r.sha256,
      createdAt: r.created_at
    },
    r.consent_attested_at,
    r.created_by
  )

/** Whether SQLite refused a write for a UNIQUE constraint, anywhere in err's chain. */
const isUniqueViolation = (err: unknown): boolean => {
  const seen = new Set<unknown>()
  for (let e: unknown = err; typeof e === "object" && e !== null && !seen.has(e);) {
    seen.add(e)
    if (e instanceof Error && e.message.toUpperCase().includes("UNIQUE CONSTRAINT FAILED")) return true
    e = "cause" in e ? e.cause : undefined
  }
  return false
}

/** Creates the owner-only voice directory and refuses a planted symlink. */
const ensurePrivateDir = (d: string): Effect.Effect<void, VoiceFileError> =>
  Effect.try({
    try: () => {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 })
      const info = fs.lstatSync(d)
      if (!info.isDirectory()) throw new Error("the custom voice directory is not a directory")
      if ((info.mode & 0o777) !== 0o700) fs.chmodSync(d, 0o700)
    },
    catch: fileError
  })

const removeQuietly = (p: string) => {
  try {
    fs.rmSync(p, { force: true })
  } catch {
    // Go ignores os.Remove's error here.
  }
}

/** The voice store of one root (Go's *voices.Store). */
export class VoiceStore {
  private readonly sql: SqlClient.SqlClient
  /** Serializes the name and limit checks with their insert. */
  private readonly lock = Semaphore.makeUnsafe(1)

  constructor(
    private readonly st: Store.Store,
    private readonly root: string
  ) {
    this.sql = st.sql
  }

  /** Every profile, oldest first. */
  readonly list = Effect.fn("voices.list")({ self: this }, function* () {
    const rows = yield* this.sql<Row>`SELECT id, name, duration_ms, size_bytes, sha256, created_at, created_by,
      consent_attested_at FROM tts_custom_voices ORDER BY created_at, id`
    return rows.map(fromRow)
  })

  /** A profile, or undefined. */
  readonly get = Effect.fn("voices.get")({ self: this }, function* (id: string) {
    if (!ID_PATTERN.test(id)) return undefined
    const rows = yield* this.sql<Row>`SELECT id, name, duration_ms, size_bytes, sha256, created_at, created_by,
      consent_attested_at FROM tts_custom_voices WHERE id = ${id}`
    return rows[0] === undefined ? undefined : fromRow(rows[0])
  })

  private fileMatches(v: Voice): string {
    const p = path(this.root, v.id)
    if (p === undefined) return ""
    try {
      return sha256Hex(fs.readFileSync(p)) === v.sha256 ? p : ""
    } catch {
      return ""
    }
  }

  /** The reference path of a stored voice whose file still matches its checksum ("" otherwise). */
  readonly resolve = Effect.fn("voices.resolve")({ self: this }, function* (id: string) {
    const v = yield* this.get(id)
    return v === undefined ? "" : this.fileMatches(v)
  })

  /** Every stored voice whose file matches, by id, to its path. */
  readonly referenceFiles = Effect.fn("voices.referenceFiles")({ self: this }, function* () {
    const list = yield* this.list()
    const out: Record<string, string> = {}
    for (const v of list) {
      const p = this.fileMatches(v)
      if (p !== "") out[v.id] = p
    }
    return out
  })

  private nameAvailable(name: string, except: string) {
    return Effect.flatMap(
      this.sql<{ id: string }>`SELECT id FROM tts_custom_voices WHERE name_key = ${nameKey(name)}`,
      (rows) => (rows[0] === undefined || rows[0].id === except ? Effect.void : Effect.fail(nameTaken()))
    )
  }

  /** Validates and stores a profile. consent must be true: the creator attests they may use this voice. */
  readonly create = Effect.fn("voices.create")(
    { self: this },
    function* (name: string, consent: boolean, audio: Uint8Array, createdBy: string) {
      if (!consent) {
        return yield* voiceError("consent_required", "Confirm that you have permission to use this voice.")
      }
      const parsed = yield* Effect.fromResult(parseName(name))
      const self = this
      return yield* this.lock.withPermits(1)(
        Effect.gen(function* () {
          yield* self.nameAvailable(parsed, "")
          const total = yield* self.st.countVoices()
          if (total >= LIMIT) {
            return yield* voiceError(
              "voice_limit_reached",
              `At most ${LIMIT} custom voices can be stored. Delete one first.`
            )
          }
          const n = yield* Effect.fromResult(normalizeAudio(audio))
          const now = new Date().toISOString()
          const v = makeVoice(
            {
              id: `voice-${randomHex(6)}`,
              name: parsed,
              durationMs: n.durationMs,
              sizeBytes: n.wav.length,
              sha256: sha256Hex(n.wav),
              createdAt: now
            },
            now,
            createdBy
          )
          yield* ensurePrivateDir(dir(self.root))
          const target = join(dir(self.root), `${v.id}.wav`)
          const tmp = `${target}.${randomHex(4)}.partial`
          // Go removes both files whenever the write or the INSERT fails, a cancelled request included.
          // The step is uninterruptible apart from the INSERT itself, so an interruption either lands in
          // the INSERT (and the files go) or after it has stored the row (and the file stays with it).
          yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              yield* Effect.try({
                try: () => {
                  fs.writeFileSync(tmp, n.wav, { mode: 0o600 })
                  fs.chmodSync(tmp, 0o600)
                  fs.renameSync(tmp, target)
                },
                catch: fileError
              })
              yield* restore(self.sql`INSERT INTO tts_custom_voices (id, name, name_key, sha256, size_bytes, duration_ms,
              created_at, created_by, consent_statement, consent_attested_at) VALUES (${v.id}, ${v.name},
              ${nameKey(v.name)}, ${v.sha256}, ${v.sizeBytes}, ${v.durationMs}, ${now}, ${createdBy},
              ${CONSENT_STATEMENT_ID}, ${now})`)
            })
          ).pipe(
            Effect.onError(() =>
              Effect.sync(() => {
                removeQuietly(tmp)
                removeQuietly(target)
              })
            ),
            Effect.catchIf(isUniqueViolation, () => Effect.fail(nameTaken()))
          )
          return v
        })
      )
    }
  )

  /** Changes a profile's display name. */
  readonly rename = Effect.fn("voices.rename")({ self: this }, function* (id: string, name: string) {
    const self = this
    return yield* this.lock.withPermits(1)(
      Effect.gen(function* () {
        const v = yield* self.get(id)
        if (v === undefined) return yield* notFound()
        const parsed = yield* Effect.fromResult(parseName(name))
        yield* self.nameAvailable(parsed, id)
        yield* self.sql`UPDATE tts_custom_voices SET name = ${parsed}, name_key = ${nameKey(parsed)} WHERE id = ${id}`.pipe(
          Effect.catchIf(isUniqueViolation, () => Effect.fail(nameTaken()))
        )
        return { ...v, name: parsed }
      })
    )
  })

  /** Deletes a profile and its recording. The row goes first, so a request racing the delete fails cleanly. */
  readonly remove = Effect.fn("voices.remove")({ self: this }, function* (id: string) {
    const self = this
    return yield* this.lock.withPermits(1)(
      Effect.gen(function* () {
        const v = yield* self.get(id)
        if (v === undefined) return yield* notFound()
        yield* self.sql`DELETE FROM tts_custom_voices WHERE id = ${id}`
        const target = join(dir(self.root), `${id}.wav`)
        yield* Effect.try({ try: () => fs.rmSync(target, { force: true }), catch: fileError })
        return v
      })
    )
  })
}

/** The voice store of one root (Go's voices.New). */
export const make = (st: Store.Store, rootDir: string): VoiceStore => new VoiceStore(st, rootDir)

/**
 * Identifies the stored custom voice set; the warm speech server restarts when it changes, since it
 * loads voices at launch. "error" when it can't be read.
 */
export const stamp = (st: Store.Store): Effect.Effect<string> =>
  st.voices().pipe(
    Effect.map((list) => list.map((v) => `${v.id}:${v.sha256};`).join("")),
    Effect.orElseSucceed(() => "error")
  )
