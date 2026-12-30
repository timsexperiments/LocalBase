// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A media runtime over the fake backend for a test gateway. */
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { loadSync } from "../../../src/backends/definition.ts"
import type { Catalog } from "../../../src/catalog/catalog.ts"
import type { Config as GatewayConfig } from "../../../src/gateway/server.ts"
import type { Controller } from "../../../src/memory/controller.ts"
import { fromSpec } from "../../../src/models/fromSpec.ts"
import type * as R from "../../../src/root/root.ts"
import { ModelNotFoundError } from "../../../src/runtime/errors.ts"
import { Service, serviceDeps } from "../../../src/runtime/service.ts"
import type { Target } from "../../../src/runtime/target.ts"
import { type Config, emptyConfig } from "../../../src/store/config.ts"
import type * as Store from "../../../src/store/store.ts"
import { ensureFakeBackend } from "../../fixture.ts"
import { controller, freePort, installSparse, run, StepHost } from "../../runtime/llmtest.ts"
import { chatBody, DECISION_MODEL, EMBEDDING_MODEL, type Gateway, newGateway, type Options } from "../gatewaytest.ts"

export const SPEECH_MODEL = "qwen3-tts-1.7b-base-q4_k_m"
export const IMAGE_MODEL = "z-image-turbo-q4_0"
export const TRANSCRIPTION_MODEL = "whisper-base-q8_0"

export type Modality = "stt" | "tts" | "image" | "video"

/** The backend and binary each modality's fake runtime uses. */
const BACKENDS: Record<Modality, readonly [backend: string, binary: string]> = {
  stt: ["whisper.cpp-metal", "whisper-server"],
  tts: ["tts-server", "tts-server"],
  image: ["stable-diffusion.cpp-metal", "sd-server"],
  video: ["stable-diffusion.cpp-metal", "sd-server"]
}

/** A runtime for modality serving modelId on the fake backend, its model installed as sparse files. */
export const fakeService = async (
  env: {
    readonly root: R.Root
    readonly store: Store.Store
    readonly cat: Catalog
    readonly memory?: Controller
  },
  modality: Modality,
  modelId: string
): Promise<Service> => {
  const spec = env.cat.byId(modelId)
  if (spec === undefined) throw new Error(`no catalog entry ${modelId}`)
  const dir = env.root.modelsDir(modality)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  installSparse(dir, spec)
  const m = fromSpec(spec)
  const [backendId, binary] = BACKENDS[modality]
  const template = loadSync("").get(backendId)
  if (template === undefined) throw new Error(`no backend ${backendId}`)
  // Only the launch contract comes from the registry. The fake runs on the host CPU.
  const backend = { ...template, platforms: [{ os: "*", arch: "*", accelerator: "cpu" }] }
  const cfg: Config = { ...emptyConfig(), active: { [modality]: modelId }, selected: { [modality]: [modelId] } }
  return run(
    Service.make(
      serviceDeps({
        modality,
        catalog: env.cat,
        store: env.store,
        memory: env.memory ?? controller(new StepHost(50)),
        config: () => cfg,
        gate: (id) => {
          if (id !== modelId) return Effect.fail(new ModelNotFoundError())
          const t: Target = {
            modelId: id,
            model: m,
            variant: m.variants[0],
            backend,
            dir,
            manual: false,
            imported: false
          }
          return Effect.succeed({ target: t })
        },
        modelsDir: dir,
        rootDir: env.root.dir,
        cacheDir: join(env.root.dir, "cache"),
        host: "127.0.0.1",
        port: freePort(),
        binaries: { [binary]: ensureFakeBackend() },
        verify: () => Effect.void
      })
    )
  )
}

/**
 * A gateway (no-auth unless o says otherwise) whose modality runtime is the fake backend serving
 * modelId, on the gateway's memory controller.
 */
export const mediaGateway = async (
  modality: Modality,
  modelId: string,
  o: Options = {}
): Promise<{ readonly g: Gateway; readonly svc: Service }> => {
  let svc: Service | undefined
  const { configure, ...rest } = o
  const g = await newGateway({
    noAuth: true,
    ...rest,
    configure: async (env) => {
      svc = await fakeService(env, modality, modelId)
      const more: Partial<GatewayConfig> = configure === undefined ? {} : await configure(env)
      return { ...more, [modality]: svc }
    }
  })
  return { g, svc: svc! }
}

/** A mono 16-bit PCM WAV at rate holding data. */
export const pcm16WAV = (rate: number, data: Uint8Array): Uint8Array => {
  const b = Buffer.alloc(44 + data.length)
  b.write("RIFF", 0, "latin1")
  b.writeUInt32LE(36 + data.length, 4)
  b.write("WAVEfmt ", 8, "latin1")
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(rate, 24)
  b.writeUInt32LE(2 * rate, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write("data", 36, "latin1")
  b.writeUInt32LE(data.length, 40)
  Buffer.from(data).copy(b, 44)
  return new Uint8Array(b)
}

const wavForm = (say: string) => {
  const form = new FormData()
  form.append("model", TRANSCRIPTION_MODEL)
  form.append("prompt", say)
  form.append("file", new Blob([pcm16WAV(16000, new Uint8Array(16000))], { type: "audio/wav" }), "a.wav")
  return form
}

export const EDIT_MODEL = "dreamshaper-v8"
const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAADklEQVR4nGNgGAWgEAAAAQgAAaUERR4AAAAASUVORK5CYII="
const editForm = (say: string) => {
  const form = new FormData()
  form.append("model", EDIT_MODEL)
  form.append("prompt", say)
  form.append("image", new Blob([Buffer.from(TINY_PNG, "base64")], { type: "image/png" }), "a.png")
  return form
}

const decision = (say: string) => ({
  model: DECISION_MODEL,
  state: say,
  questions: { q: { type: "choice", criteria: { a: "x", b: "y" } } }
})

/** One inference route of each kind: what serves it, and a request saying something to its fake backend. */
export const MODALITIES: Readonly<
  Record<
    string,
    {
      readonly runtime?: readonly [Modality, model: string]
      readonly path: string
      readonly body: (say: string) => string | FormData | object
    }
  >
> = {
  chat: { path: "/v1/chat/completions", body: (say) => chatBody(say) },
  embeddings: { path: "/v1/embeddings", body: (say) => ({ model: EMBEDDING_MODEL, input: say }) },
  decision: { path: "/v1/systemone", body: decision },
  image: { runtime: ["image", IMAGE_MODEL], path: "/v1/images/generations", body: (say) => ({ prompt: say }) },
  "image edit": { runtime: ["image", EDIT_MODEL], path: "/v1/images/edits", body: editForm },
  speech: {
    runtime: ["tts", SPEECH_MODEL],
    path: "/v1/audio/speech",
    body: (say) => ({ model: SPEECH_MODEL, input: say, voice: "default" })
  },
  transcription: { runtime: ["stt", TRANSCRIPTION_MODEL], path: "/v1/audio/transcriptions", body: wavForm }
}

/** A no-auth gateway serving one of MODALITIES, a request to it, and the model its runtime has loaded. */
export const openModality = async (name: string, o: Options = {}) => {
  const { runtime, path, body } = MODALITIES[name]!
  const send = (g: Gateway) => (say: string) => g.post(path, body(say))
  if (runtime === undefined) {
    const g = await newGateway({ fake: true, noAuth: true, ...o })
    return { g, say: send(g), loaded: () => g.llm.running().modelId }
  }
  const { g, svc } = await mediaGateway(...runtime, o)
  return { g, say: send(g), loaded: () => svc.running() }
}
