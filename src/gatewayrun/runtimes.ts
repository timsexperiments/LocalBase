// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The memory controller, the model library, the LLM manager, the media services and the video jobs. */
import { Effect } from "effect"
import { join } from "node:path"
import { probeAccelerators } from "../backends/host.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { recordActive } from "../conf/active.ts"
import { ineligible } from "../conf/conf.ts"
import { environment, valueOf } from "../conf/environment.ts"
import type * as GatewayConfig from "../conf/GatewayConfig.ts"
import { byId } from "../install/byid.ts"
import { open as openLibrary } from "../library/library.ts"
import { Controller } from "../memory/controller.ts"
import { GIB } from "../memory/estimate.ts"
import { GPUPool } from "../memory/gpupool.ts"
import { spawner } from "../memory/process.ts"
import { type GPUMemory, gpuMemoryNowWith } from "../memory/specs.ts"
import { type HostProvider, makeHostProvider, probeGpuWorkingSet } from "../memory/host.ts"
import { RESERVE_BYTES } from "../placement/placement.ts"
import type { Root } from "../root/root.ts"
import { resolveBinary } from "../runtime/binaries.ts"
import { failure, type RuntimeFailure } from "../runtime/errors.ts"
import { hostPlacement } from "../runtime/hostPlacement.ts"
import { LLM, llmDeps } from "../runtime/llm.ts"
import { MEDIA_DEFAULT_PORTS, portInBlock } from "../runtime/ports.ts"
import { IdleRecovery } from "../runtime/recovery.ts"
import { Service, serviceDeps } from "../runtime/service.ts"
import { speechMarking } from "../runtime/speech.ts"
import { errorText } from "../shared/errors.ts"
import { type Config as StoreConfig } from "../store/config.ts"
import type { Store } from "../store/handle.ts"
import { stamp as voiceStamp } from "../voices/voices.ts"
import type { ServeOptions } from "./options.ts"
import { newVideoJobs } from "./video.ts"

/** Reads the GPU limit from Metal once the managed llama-server exists, and logs it the first time. */
const gpuProbe = (host: HostProvider, runtimesDir: string) => {
  let logged = false
  return Effect.suspend(() => {
    const bin = resolveBinary(runtimesDir, "llama-server")
    if (typeof bin !== "string") return Effect.void
    return probeGpuWorkingSet(host, bin).pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.flatMap((v) => {
        if (v._tag === "None" || v.value === undefined || logged) return Effect.void
        logged = true
        return Effect.logInfo("Read the GPU memory limit from Metal.").pipe(
          Effect.annotateLogs({ event: "memory.gpu-limit", gpu_limit_bytes: v.value, source: "metal" })
        )
      }),
      Effect.ignore
    )
  })
}

/** The --install-missing hook, undefined without consent (the runtime answers 409 then). */
export const installer = (
  allowed: boolean,
  deps: Parameters<typeof byId>[0]
): ((id: string) => Effect.Effect<void, RuntimeFailure>) | undefined => {
  if (!allowed) return undefined
  return Effect.fnUntraced(function* (id: string) {
    yield* Effect.logInfo(`Installing selected model ${id}.`).pipe(
      Effect.annotateLogs({ event: "models.install-started", model_id: id })
    )
    let completed = false
    yield* byId(deps, id, (ev) => {
      if (ev.kind === "completed") completed = true
    }).pipe(
      Effect.tapError((err) =>
        Effect.logError(`Selected model ${id} installation failed.`).pipe(
          Effect.annotateLogs({ event: "models.install-failed", model_id: id, error: err.message })
        )
      ),
      Effect.mapError((err) => failure(err.message))
    )
    if (completed) {
      yield* Effect.logInfo(`Selected model ${id} installation completed.`).pipe(
        Effect.annotateLogs({ event: "models.install-completed", model_id: id })
      )
    }
  })
}

/** The configured external binaries of the media backends, by name ("" means the managed one). */
const mediaBinaries: Effect.Effect<Record<string, string>> = Effect.all({
  "whisper-server": valueOf(environment.whisperServer),
  "tts-server": valueOf(environment.ttsServer),
  crispasr: valueOf(environment.crispasr),
  "sd-server": valueOf(environment.sdServer)
})

export interface RuntimeInput {
  readonly options: ServeOptions
  readonly settings: GatewayConfig.GatewaySettings
  readonly root: Root
  readonly store: Store
  readonly catalog: Catalog
  /** The startup configuration (src/gatewayrun/startup.ts). */
  readonly config: StoreConfig
}

export const makeRuntimes = Effect.fnUntraced(function* (input: RuntimeInput) {
  const { options, settings, root, store, catalog, config } = input
  const host = yield* makeHostProvider
  const bypassMemoryCheck = options.bypassMemoryCheck === true
  const memory = yield* Controller.make(
    host,
    { percent: config.systemReserve.percent, minimumGB: config.systemReserve.minimumGb },
    bypassMemoryCheck
  )
  const memoryGB = Math.floor(host.topology().systemCapacity / GIB + 0.5)
  const probeGPU = gpuProbe(host, root.runtimesDir)
  yield* Effect.forkScoped(probeGPU)

  const library = yield* openLibrary(root, store, catalog, yield* probeAccelerators({}))
  for (const d of library.registry.skipped()) {
    yield* Effect.logWarning("Skipped a custom backend definition: " + d).pipe(
      Effect.annotateLogs({ event: "backend.definition-skipped" })
    )
  }
  const installMissing = options.installMissing === true || config.installMissingModels
  const install = installer(installMissing, {
    catalog,
    root,
    store,
    started: config,
    ineligible: (s) => ineligible(s, config.allowExperimental)
  })
  const selectionKey = (modelId: string) => library.selectionKey(modelId)
  const recovery = new IdleRecovery(memory)
  const spawn = yield* spawner
  let known: ReadonlyArray<GPUMemory> = []
  // The GPUs stay the same while the gateway runs, and nvidia-smi can time out.
  const gpus = Effect.suspend(() =>
    known.length > 0
      ? Effect.succeed(known)
      : Effect.tap(gpuMemoryNowWith(spawn), (found) => Effect.sync(() => (known = found)))
  )
  const placement = yield* hostPlacement({ store, deviceId: library.deviceId, memory })
  const gpuPool = yield* GPUPool.make(RESERVE_BYTES, bypassMemoryCheck)

  let manager: LLM | undefined
  // A switch to another configured model makes it the active one.
  const activate = (kind: string, modelId: string): Effect.Effect<void> =>
    manager === undefined
      ? Effect.void
      : recordActive(root.dir, store.sql, manager, kind, modelId).pipe(
          Effect.catch((err) =>
            Effect.logWarning(`Could not record the active ${kind} model.`).pipe(
              Effect.annotateLogs({ event: "config.save-failed", error: errorText(err) })
            )
          )
        )
  const shared = {
    catalog,
    store,
    memory,
    selectionKey,
    ...(install !== undefined ? { install } : {}),
    activate,
    recovery,
    gpus,
    queueCapacity: settings.queue.capacity,
    queueTimeoutMs: settings.queue.timeoutMs
  }
  const llm = yield* LLM.make(
    llmDeps({
      ...shared,
      root: root.dir,
      modelsDir: root.modelsDir("llm"),
      runtimesDir: root.runtimesDir,
      memoryGB,
      ctxOverride: options.ctxSize ?? 0,
      // --llm-port, else the port block's; 0 is the configured port.
      portOverride: options.llmPort ?? portInBlock(options.runtimePortBase ?? 0, "llm", 0),
      modelFileOverride: settings.llmModelFile ?? "",
      binary: settings.llamaServer,
      beforeSwitch: probeGPU,
      gate: library.gate(),
      placement,
      gpuPool
    }),
    structuredClone(config)
  )
  manager = llm
  recovery.add(llm)
  library.installMissing = installMissing
  library.hfToken = () => llm.config().hfToken

  // The media modalities: one supervised backend each.
  const binaries = yield* mediaBinaries
  const hostPort = (name: string, defaultHost: string, defaultPort: number): readonly [string, number] => {
    const asked = options.media?.[name]
    const h = asked?.host !== undefined && asked.host !== "" ? asked.host : defaultHost
    if (asked?.port !== undefined && asked.port !== 0) return [h, asked.port]
    return [h, portInBlock(options.runtimePortBase ?? 0, name, defaultPort)]
  }
  const service = (modality: string, task: string, defaultHost: string, defaultPort: number) => {
    if (options.media?.[modality]?.off === true) return Effect.succeed(undefined)
    const [host, port] = hostPort(modality, defaultHost, defaultPort)
    return Service.make(
      serviceDeps({
        ...shared,
        modality,
        config: () => llm.config(),
        gate: library.gateFor(task),
        runtimesDir: root.runtimesDir,
        modelsDir: root.modelsDir(modality),
        rootDir: root.dir,
        cacheDir: join(root.dir, "cache"),
        host,
        port,
        binaries,
        ...(modality === "tts"
          ? {
              // A changed voice set or marking setting restarts the speech server.
              extraKey: () => Effect.zipWith(voiceStamp(store), speechMarking(store), (s, m) => `${s}|marking=${m}`)
            }
          : {})
      })
    )
  }
  const local = "127.0.0.1"
  const stt = yield* service("stt", "transcription", config.sttHost, config.sttPort)
  const tts = yield* service("tts", "speech", local, MEDIA_DEFAULT_PORTS["tts"] ?? 8092)
  const image = yield* service("image", "image", local, MEDIA_DEFAULT_PORTS["image"] ?? 8090)
  const video = yield* service("video", "video", local, MEDIA_DEFAULT_PORTS["video"] ?? 8091)
  const media = [stt, tts, image, video].filter((s): s is Service => s !== undefined)
  for (const s of media) recovery.add(s)
  const videoJobs = video === undefined ? undefined : yield* newVideoJobs(video, root)

  return { memory, memoryGB, library, recovery, llm, stt, tts, image, video, media, videoJobs }
})

export type Runtimes = Effect.Success<ReturnType<typeof makeRuntimes>>
