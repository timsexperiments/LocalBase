// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Speech backends (internal/runtime/speech.go; TS speech-supervisor.ts and the CrispASR screen).
 * Both keep the model resident and answer one request at a time.
 */
import { Effect, Result } from "effect"
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Spec } from "../catalog/spec.ts"
import { known, ROLE_PROJECTOR } from "../models/model.ts"
import type { Store } from "../store/handle.ts"
import * as Voices from "../voices/voices.ts"
import { supportPath } from "./binaries.ts"
import { failure, type RuntimeFailure } from "./errors.ts"
import { fileExists } from "./files.ts"
import { type CommandContext, environ, type ServiceCommand } from "./image.ts"
import type { Life } from "./life.ts"
import { artifactPath, defaultVoice, gpuAccelerator, type Target } from "./target.ts"
import { errorText } from "../shared/errors.ts"

/** Bounds of the Qwen TTS talker (TS SPEECH_CONTEXT_TOKENS, SPEECH_MAX_FRAMES). */
export const SPEECH_CONTEXT_TOKENS = 2048
export const SPEECH_MAX_FRAMES = 256
export const SPEECH_SAMPLE_RATE = 24000

/** The Go setting that controls CrispASR's AI-content marking ("on", the default, or "off"). */
export const SPEECH_MARKING_KEY = "speech.provenance-marking"

/** CrispASR's full opt-out: no watermark, no C2PA signing, no spoken disclaimer, with the attestation. */
export const MARKING_OPT_OUT: ReadonlyArray<string> = [
  "--no-watermark",
  "--no-c2pa",
  "--no-spoken-disclaimer",
  "--accept-marking-responsibility"
]

/** The support file the managed CrispASR package carries. */
export const MISAKI_DICT = "misaki-merged.json"

/** Whether synthesized speech is marked. Unset or unreadable means marked: opting out takes "off". */
export const speechMarking = (st: Store | undefined): Effect.Effect<boolean> => {
  if (st === undefined) return Effect.succeed(true)
  return Effect.map(Effect.result(st.setting(SPEECH_MARKING_KEY)), (r) =>
    Result.isFailure(r) ? true : r.success !== "off"
  )
}

/**
 * A tts-server model's voices: the catalog reference clips plus stored custom voices whose
 * recording still matches its checksum.
 */
export const speakerFiles = (
  spec: Spec | undefined,
  t: Target,
  store: Store | undefined,
  rootDir: string
): Effect.Effect<Record<string, string>> =>
  Effect.gen(function* () {
    const out: Record<string, string> = {}
    for (const v of spec?.ttsRuntime?.referenceVoices ?? []) {
      const p = join(t.dir, v.artifactFilename)
      if (fileExists(p)) out[v.name] = p
    }
    if (store !== undefined && rootDir !== "") {
      const files = yield* Effect.result(Voices.make(store, rootDir).referenceFiles())
      if (Result.isSuccess(files)) Object.assign(out, files.success)
    }
    return out
  })

export interface SpeechContext extends CommandContext {
  readonly store: Store | undefined
  readonly rootDir: string
  readonly runtimesDir: string
  readonly cacheDir: string
}

const notInstalled = (t: Target) => (e: RuntimeFailure) =>
  failure(`${t.backend.name} is not installed on this device: ${errorText(e)}`)

export const ttsServerCommand = (
  c: SpeechContext,
  life: Life,
  t: Target,
  host: string,
  port: number,
  weights: string
): Effect.Effect<ServiceCommand, RuntimeFailure> =>
  Effect.gen(function* () {
    const projector = artifactPath(t, ROLE_PROJECTOR)
    if (projector === "") return yield* failure(`${t.backend.name} needs the model's projector file`)
    const bin = yield* c.binary(life, "tts-server", t).pipe(Effect.mapError(notInstalled(t)))
    const args = [
      "--host",
      host,
      "--port",
      String(port),
      "--offline",
      "-m",
      weights,
      "-mm",
      projector,
      "-c",
      String(SPEECH_CONTEXT_TOKENS),
      "-n",
      String(SPEECH_MAX_FRAMES),
      "-t",
      "4",
      "-tb",
      "4",
      "--tts-lang",
      "en"
    ]
    const speakers = yield* speakerFiles(c.spec(t), t, c.store, c.rootDir)
    for (const n of Object.keys(speakers).sort()) args.push("--voice", `${n}=${speakers[n]}`)
    return { name: "tts-server", bin, dir: "", args, env: undefined, health: "/health", startupMs: 0 }
  })

/**
 * CrispASR's HTTP server for a Kokoro variant, configured as the TTS screen qualified it: the
 * pinned Misaki dictionary with builtin-only G2P; no punctuation model and no network access
 * (blocked proxies); voices resolved from the model directory. AI-content marking stays on unless
 * speech.provenance-marking is "off".
 */
export const crispasrCommand = (
  c: SpeechContext,
  life: Life,
  t: Target,
  host: string,
  port: number,
  weights: string
): Effect.Effect<ServiceCommand, RuntimeFailure> =>
  Effect.gen(function* () {
    const arch = t.variant?.architecture
    if (arch === undefined || !known(arch)) {
      return yield* failure(`${t.backend.name} needs the model's architecture (kokoro or qwen3-tts), which is unknown`)
    }
    if (arch.value !== "kokoro") {
      return yield* failure(
        `${t.backend.name} runs ${arch.value} only with a reference voice and consent attestation, which LocalBase does not pass yet`
      )
    }
    const bin = yield* c.binary(life, "crispasr", t).pipe(Effect.mapError(notInstalled(t)))
    const voice = defaultVoice(t)
    if (voice === "") return yield* failure(`${t.backend.name} needs a Kokoro voice file in the variant`)
    const cache = join(c.cacheDir, "crispasr")
    try {
      mkdirSync(cache, { recursive: true, mode: 0o700 })
    } catch (e) {
      return yield* failure(errorText(e))
    }
    const args = [
      "--server",
      "--host",
      host,
      "--port",
      String(port),
      "--backend",
      "kokoro",
      "-m",
      weights,
      "--voice",
      voice,
      "--voice-dir",
      t.dir,
      "-l",
      "en",
      "-t",
      "4",
      "--cache-dir",
      cache,
      "--no-punctuation"
    ]
    const acc = gpuAccelerator(t)
    if (acc === "") args.push("--no-gpu")
    else args.push("--gpu-backend", acc)
    if (!(yield* speechMarking(c.store))) args.push(...MARKING_OPT_OUT)
    const env = [
      ...environ(),
      "CRISPASR_KOKORO_G2P=builtin-only",
      "HTTPS_PROXY=http://127.0.0.1:9",
      "HTTP_PROXY=http://127.0.0.1:9",
      "ALL_PROXY=http://127.0.0.1:9",
      "NO_PROXY=127.0.0.1,localhost",
      `XDG_CACHE_HOME=${cache}`
    ]
    // Without the dictionary CrispASR's builtin G2P mispronounces common words, so a missing one is
    // an install fault, not a fallback.
    let dict = supportPath(c.runtimesDir, "crispasr", MISAKI_DICT)
    if (dict === "" || !fileExists(dict)) dict = join(dirname(bin), MISAKI_DICT) // an operator-provided build
    if (!fileExists(dict)) {
      return yield* failure(
        `${t.backend.name} needs the pinned Misaki dictionary (${MISAKI_DICT}), which is not installed`
      )
    }
    env.push(`CRISPASR_MISAKI_DICT_PATH=${dict}`)
    return { name: "crispasr", bin, dir: t.dir, args, env, health: "/health", startupMs: 0 }
  })
