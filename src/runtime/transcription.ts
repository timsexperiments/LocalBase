// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Transcription with whisper-server. Whisper makes up words for silence, so the parts without speech
 * are cut out first by a small voice detector the executable carries.
 */
import { Effect } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import sileroFile from "../../assets/runtime/silero-vad-v5.1.2.bin" with { type: "file" }
import { errorText } from "../shared/errors.ts"
import { BACKEND_KEY_VARIABLE, keyAndSecretPath } from "./access.ts"
import { askProgram, type CommandContext, installedBinary, type ServiceCommand } from "./command.ts"
import { failure, type RuntimeFailure } from "./errors.ts"
import type { Life } from "./life.ts"
import { cpuOnlyBackend, type Target } from "./target.ts"

/** ggml-silero-v5.1.2.bin at revision 9ffd54a of https://huggingface.co/ggml-org/whisper-vad. */
const SILERO_SHA256 = "29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf"

export interface TranscriptionContext extends CommandContext {
  readonly cacheDir: string
}

const isSilero = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex") === SILERO_SHA256

/**
 * whisper-server's own 0.5 and 30 ms drop whispers and very quiet speech. At 0.1 the
 * larger models start to write something for long steady noise. The padding keeps the quiet starts and ends of words.
 */
const SENSITIVITY = { "--vad-threshold": "0.15", "--vad-speech-pad-ms": "200" }

/** The voice detector as a file whisper-server can open. It is written again when it is missing or changed. */
const voiceDetector = (cacheDir: string) =>
  Effect.try({
    try: () => {
      if (cacheDir === "") throw new Error("there is no cache folder")
      const path = join(cacheDir, "silero-vad-v5.1.2.bin")
      try {
        if (isSilero(readFileSync(path))) return path
      } catch {
        // not written yet
      }
      const bytes = readFileSync(sileroFile)
      if (!isSilero(bytes)) throw new Error("the voice detector does not match its checksum")
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
      const partial = `${path}.${process.pid}`
      try {
        writeFileSync(partial, bytes, { mode: 0o600 })
        renameSync(partial, path)
      } finally {
        rmSync(partial, { force: true })
      }
      return path
    },
    catch: (e) => failure(errorText(e))
  })

/**
 * The options that keep silence out, of those this build takes: a person's own build may be older.
 * whisper-server crashes on silence in verbose_json unless it leaves out the language probabilities, so
 * a build that can't leave them out goes without voice detection.
 */
const speechOptions = Effect.fnUntraced(function* (bin: string, cacheDir: string) {
  const usage = (yield* askProgram({ bin }, ["--help"], { combined: true })) ?? ""
  const takes = (flag: string) => new RegExp(`(?:^|[\\s,])${flag}(?![\\w-])`).test(usage)
  const args = ["--suppress-nst", "--split-on-word"].filter(takes)
  if (!["--vad", "--vad-model", "--no-language-probabilities"].every(takes)) return { args, detectsVoice: false }
  const detector = yield* voiceDetector(cacheDir).pipe(
    Effect.tapError((e) =>
      Effect.logWarning(`Transcription runs without voice detection: ${e.message}`).pipe(
        Effect.annotateLogs({ event: "runtime.voice-detection-unavailable", runtime: "stt" })
      )
    ),
    Effect.orElseSucceed(() => "")
  )
  if (detector === "") return { args, detectsVoice: false }
  const sensitivity = Object.entries(SENSITIVITY).filter(([flag]) => takes(flag))
  return {
    args: [...args, "--no-language-probabilities", "--vad", "--vad-model", detector, ...sensitivity.flat()],
    detectsVoice: true
  }
})

export const whisperCommand = (
  c: TranscriptionContext,
  life: Life,
  t: Target,
  host: string,
  port: number,
  file: string
): Effect.Effect<ServiceCommand, RuntimeFailure, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const bin = yield* installedBinary(c, life, "whisper-server", t)
    const access = keyAndSecretPath(BACKEND_KEY_VARIABLE)
    const device = cpuOnlyBackend(t.backend) ? ["--no-gpu"] : []
    const speech = yield* speechOptions(bin, c.cacheDir)
    const address = ["--host", host, "--port", String(port), "--request-path", access.basePath]
    return {
      name: "whisper-server",
      bin,
      dir: "",
      args: ["--model", file, ...address, ...device, ...speech.args],
      access,
      health: "/health",
      startupMs: 0,
      detectsVoice: speech.detectsVoice
    }
  })
