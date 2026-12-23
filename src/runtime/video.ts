// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * sd-server video runtimes: a catalog model with a video profile, eligible on this device, with every
 * artifact verified, served by the pinned sd-server in vid_gen mode.
 */
import { Effect } from "effect"
import { dirname, join, resolve } from "node:path"
import type { Artifact, Spec } from "../catalog/spec.ts"
import { videoRefusal, windowsVideoPreview } from "../catalog/spec.ts"
import { verify as installVerify } from "../install/install.ts"
import { GIB } from "../memory/estimate.ts"
import type { Topology } from "../memory/host.ts"
import { failure, LaunchError, type RuntimeFailure } from "./errors.ts"
import { fileExists } from "./files.ts"
import { BACKEND_KEY_VARIABLE, bearerKey } from "./access.ts"
import { type CommandContext, installedBinary, type ServiceCommand } from "./command.ts"
import { jsNumber, requireSdGPUContract } from "./image.ts"
import type { Life } from "./life.ts"
import type { Target } from "./target.ts"
import { errorText } from "../shared/errors.ts"

export const VIDEO_STARTUP_MS = 180_000

export const EXPERIMENTAL_OPT_IN = "Experimental models require models.allowExperimental = true."

/** Checks a catalog artifact before a video launch: size and sha256, with the checksum cache. */
export type Verify = (path: string, a: Artifact, dir: string) => Effect.Effect<void, RuntimeFailure>

export const defaultVerify: Verify = (path, a, dir) =>
  installVerify(path, a, dir).pipe(
    Effect.asVoid,
    Effect.mapError((e) => failure(errorText(e)))
  )

/** The device a video profile must support; undefined: none runs here. */
export const videoTarget = (
  topo: Topology | undefined
): { readonly platform: string; readonly arch: string; readonly accelerator: string } | undefined => {
  if (process.platform === "darwin" && process.arch === "arm64" && topo?.unified === true) {
    return { platform: "darwin", arch: "arm64", accelerator: "apple-unified" }
  }
  // The Linux NVIDIA target needs accelerator topology, which arrives with the Linux qualification.
  return undefined
}

/** Refuses an experimental model without the opt-in and a profile that does not support this device. */
export const videoEligible = (
  spec: Spec,
  allowExperimental: boolean,
  topo: Topology | undefined
): RuntimeFailure | undefined => {
  if (spec.qualificationState === "experimental" && !allowExperimental) {
    return failure(`${spec.modelId}: ${EXPERIMENTAL_OPT_IN}`)
  }
  if (windowsVideoPreview(spec)) return allowExperimental ? undefined : failure(EXPERIMENTAL_OPT_IN)
  const target = videoTarget(topo)
  if (
    target !== undefined &&
    (spec.videoRuntime?.supportedTargets ?? []).some(
      (x) => x.platform === target.platform && x.architecture === target.arch && x.accelerator === target.accelerator
    )
  ) {
    return undefined
  }
  return new LaunchError({ code: "model_hardware_ineligible", message: `${spec.modelId}: ${videoRefusal(spec)}` })
}

/** What the sd-server vid_gen arguments are made from. */
export interface SdVideoPlan {
  /** t2v | ti2v | s2v */
  readonly mode: string
  /** vae | tae */
  readonly decoderKind: string
  readonly diffusion: string
  readonly textEncoder: string
  readonly decoder: string
  readonly audioEncoder: string
  readonly cpuOffload: boolean
  readonly flashAttention: boolean
  readonly vaeConvDirect: boolean
  readonly host: string
  readonly port: number
  /** The device has its own accelerator memory: the server is held to acceleratorBytes with --max-vram. */
  readonly discrete: boolean
  readonly acceleratorBytes: number
}

/** The sd-server vid_gen arguments. */
export const sdVideoArgs = (p: SdVideoPlan): Array<string> => {
  const decoder = p.mode === "s2v" || p.decoderKind === "vae" ? "--vae" : "--tae"
  const args = ["--diffusion-model", p.diffusion, "--t5xxl", p.textEncoder, decoder, p.decoder]
  if (p.mode === "s2v") args.push("--audio-encoder", p.audioEncoder)
  if (p.cpuOffload) args.push("--offload-to-cpu")
  if (p.flashAttention) args.push("--diffusion-fa")
  if (p.vaeConvDirect) args.push("--vae-conv-direct")
  args.push("--listen-ip", p.host, "--listen-port", String(p.port))
  if (p.discrete) args.push("--max-vram", jsNumber(p.acceleratorBytes / GIB))
  return args
}

export interface VideoContext extends CommandContext {
  readonly allowExperimental: () => boolean
  readonly topology: () => Topology | undefined
  readonly verify: Verify
  /** The accelerator bytes the model is admitted with. */
  readonly acceleratorBytes: (t: Target) => Effect.Effect<number>
}

/** The vid_gen sd-server command. */
export const sdVideoCommand = (
  c: VideoContext,
  life: Life,
  t: Target,
  host: string,
  port: number
): Effect.Effect<ServiceCommand, RuntimeFailure> =>
  Effect.gen(function* () {
    const spec = c.spec(t)
    if (spec === undefined || t.imported || spec.kind !== "video" || spec.videoRuntime === undefined) {
      return yield* failure(`Video model ${JSON.stringify(t.modelId)} has no runtime profile.`)
    }
    const refused = videoEligible(spec, c.allowExperimental(), c.topology())
    if (refused !== undefined) return yield* refused
    if (windowsVideoPreview(spec) && t.backend.id !== "stable-diffusion.cpp-cuda")
      return yield* failure("Windows video preview requires the NVIDIA CUDA backend")
    const rt = spec.videoRuntime
    const at = (name: string) => join(t.dir, name)
    const paths = [
      at(rt.artifacts.diffusionModel),
      at(rt.artifacts.textEncoder),
      at(rt.artifacts.decoder.artifactFilename)
    ]
    if (rt.mode === "s2v") paths.push(at(rt.artifacts.audioEncoder))
    for (const p of paths) if (!fileExists(p)) return yield* failure("Video model artifacts are missing.")
    for (const a of spec.artifacts) {
      if (a.expectedSizeBytes === 0 || a.sha256 === "") {
        return yield* failure(`Video model ${JSON.stringify(t.modelId)} lacks immutable artifact authority.`)
      }
      yield* c.verify(at(a.filename), a, t.dir)
    }
    const found = yield* installedBinary(c, life, "sd-server", t)
    const bin = resolve(found)
    const o = rt.qualification.launchOptions
    const topo = c.topology()
    const discrete = topo !== undefined && !topo.unified
    const args = sdVideoArgs({
      mode: rt.mode,
      decoderKind: rt.artifacts.decoder.kind,
      diffusion: paths[0]!,
      textEncoder: paths[1]!,
      decoder: paths[2]!,
      audioEncoder: rt.mode === "s2v" ? paths[3]! : "",
      cpuOffload: o.cpuOffload,
      flashAttention: o.diffusionFlashAttention,
      vaeConvDirect: o.vaeConvDirect,
      host,
      port,
      discrete,
      acceleratorBytes: discrete ? yield* c.acceleratorBytes(t) : 0
    })
    if (process.platform === "linux") {
      const r = requireSdGPUContract(bin)
      if (r !== undefined) return yield* r
    }
    return {
      name: "sd-server",
      bin,
      dir: dirname(bin),
      args,
      access: bearerKey(BACKEND_KEY_VARIABLE),
      health: "/",
      startupMs: VIDEO_STARTUP_MS
    }
  })
