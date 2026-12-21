// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A media runtime over the Go fake backend for a test gateway: openAPIGateway's service helper, and
 * newImageGateway, newSpeechGateway and newTranscriptionGateway's runtimes.
 */
import { Effect } from "effect"
import * as fs from "node:fs"
import { loadSync } from "../../../src/backends/definition.ts"
import type { Catalog } from "../../../src/catalog/catalog.ts"
import type { Config as GatewayConfig } from "../../../src/gateway/server.ts"
import type { Controller } from "../../../src/memory/controller.ts"
import { fromSpec } from "../../../src/models/legacy.ts"
import type * as R from "../../../src/root/root.ts"
import { ModelNotFoundError } from "../../../src/runtime/errors.ts"
import { Service, serviceDeps } from "../../../src/runtime/service.ts"
import type { Target } from "../../../src/runtime/target.ts"
import { type Config, emptyConfig } from "../../../src/store/config.ts"
import type * as Store from "../../../src/store/store.ts"
import { ensureFakeBackend } from "../../fixture.ts"
import { controller, freePort, installSparse, run, StepHost } from "../../runtime/llmtest.ts"
import { type Gateway, newGateway, type Options } from "../gatewaytest.ts"

export const SPEECH_MODEL = "qwen3-tts-1.7b-base-q4_k_m"
export const IMAGE_MODEL = "z-image-turbo-q4_0"
export const TRANSCRIPTION_MODEL = "whisper-base-q8_0"

export type Modality = "stt" | "tts" | "image"

/** The backend and binary each modality's fake runtime uses. */
const BACKENDS: Record<Modality, readonly [backend: string, binary: string]> = {
  stt: ["whisper.cpp-metal", "whisper-server"],
  tts: ["tts-server", "tts-server"],
  image: ["stable-diffusion.cpp-metal", "sd-server"]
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
  // Only the launch contract comes from the registry. The Go fake runs on the host CPU.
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
        host: "127.0.0.1",
        port: await freePort(),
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

/** pcm16WAV: a mono 16-bit PCM WAV at rate holding data. */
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
