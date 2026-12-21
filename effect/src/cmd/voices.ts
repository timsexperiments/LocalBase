// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `voices` (cmd/localbase/voices.go): custom TTS voices. */
import { Effect } from "effect"
import { readFileSync, statSync } from "node:fs"
import { inputf } from "../cli/cli.ts"
import { findError } from "../cli/printable.ts"
import { goStruct } from "../obs/json.ts"
import * as voices from "../voices/voices.ts"
import { type Cmd, withEnv } from "./common.ts"
import { storeOf } from "./env.ts"

/** Voices created from the CLI are attributed to the local operator. */
export const CLI_CREATOR = "cli"

export const describeVoice = (v: voices.Voice): string =>
  `${v.id} | ${v.name} | ${voices.toFixed1(v.durationMs / 1000)} s | created=${v.createdAt} | by=${v.createdBy === undefined || v.createdBy === "" ? "unknown" : v.createdBy}`

/** A voice as Go's struct marshals it. */
export const voiceJSON = (v: voices.Voice): voices.Voice =>
  goStruct({
    id: v.id,
    name: v.name,
    durationMs: v.durationMs,
    sizeBytes: v.sizeBytes,
    sha256: v.sha256,
    createdAt: v.createdAt,
    consent: goStruct({ statement: v.consent.statement, attestedAt: v.consent.attestedAt }),
    ...(v.createdBy !== undefined && v.createdBy !== "" ? { createdBy: v.createdBy } : {})
  })

/** A rejected voice operation is bad input. */
export const voiceCLIError = (err: unknown): unknown => {
  const ve = findError(err, (x): x is voices.VoiceError => x instanceof voices.VoiceError)
  return ve !== undefined ? inputf(ve.message) : err
}

export const voicesCommand = (): Cmd => ({
  name: "voices",
  summary: "Manage custom TTS voices",
  sub: [
    {
      name: "list",
      summary: "List custom TTS voices",
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          const list = yield* voices.make(storeOf(e), e.root.dir).list()
          if (list.length === 0) {
            c.info`No custom voices. Add one with: local-base voices add clip.wav --name <name> --consent`
          }
          for (const v of list) c.info`${describeVoice(v)}`
          return { voices: list.map(voiceJSON) }
        })
      )
    },
    {
      name: "add",
      summary: "Add a custom TTS voice from a 3 to 30 second WAV recording",
      usage: "<file>",
      minArgs: 1,
      maxArgs: 1,
      options: [
        { name: "name", value: "<name>", help: "Display name" },
        { name: "consent", bool: true, help: "Confirm the voice is yours or its speaker allowed it to be cloned" }
      ],
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          const name = c.string("name")
          if (!c.has("name") || name === "") {
            return yield* inputf("name: Invalid input: expected string, received undefined")
          }
          if (c.optBool("consent") !== true) {
            return yield* inputf(`Pass --consent to confirm: ${voices.CONSENT_STATEMENT}`)
          }
          const file = c.args[0] ?? ""
          let size: number
          try {
            const info = statSync(file)
            if (!info.isFile()) return yield* inputf(`Cannot read audio file: ${file}`)
            size = info.size
          } catch {
            return yield* inputf(`Cannot read audio file: ${file}`)
          }
          if (size > voices.MAX_UPLOAD_BYTES) {
            return yield* inputf(`Audio exceeds the ${Math.floor(voices.MAX_UPLOAD_BYTES / (1024 * 1024))} MiB limit.`)
          }
          let audio: Uint8Array
          try {
            audio = readFileSync(file)
          } catch {
            return yield* inputf(`Cannot read audio file: ${file}`)
          }
          const v = yield* voices
            .make(storeOf(e), e.root.dir)
            .create(name, true, audio, CLI_CREATOR)
            .pipe(Effect.mapError(voiceCLIError))
          yield* e.audit.change("voices", "create", "voice", v.id)
          c.info`Added voice ${describeVoice(v)}`
          c.info`Use it with "voice": "${v.id}" on /v1/audio/speech.`
          return { voice: voiceJSON(v) }
        })
      )
    },
    {
      name: "remove",
      summary: "Delete a custom TTS voice and its recording",
      usage: "<voiceId>",
      minArgs: 1,
      maxArgs: 1,
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          const v = yield* voices
            .make(storeOf(e), e.root.dir)
            .remove(c.args[0] ?? "")
            .pipe(Effect.mapError(voiceCLIError))
          yield* e.audit.change("voices", "delete", "voice", v.id)
          c.info`Removed voice ${v.id} (${v.name})`
          return { voice: voiceJSON(v) }
        })
      )
    }
  ]
})
