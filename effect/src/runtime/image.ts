// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * sd-server (stable-diffusion.cpp) image runtimes (internal/runtime/image.go): the TS launcher's
 * model-specific arguments (buildSdImageServerArgs) and startup budgets.
 */
import { Effect } from "effect"
import { spawnSync } from "node:child_process"
import { delimiter, dirname, join, resolve } from "node:path"
import type { Generation, Spec } from "../catalog/spec.ts"
import * as ChildEnv from "../childenv/childenv.ts"
import { failure, type RuntimeFailure } from "./errors.ts"
import { fileExists } from "./files.ts"
import type { Life } from "./life.ts"
import type { Target } from "./target.ts"
import { errorText } from "../shared/errors.ts"

export const IMAGE_DEFAULT_STARTUP_MS = 30_000
export const IMAGE_LARGE_STARTUP_MS = 180_000
/** The weight total, across every component file, at which sd-server gets the long startup budget. */
export const IMAGE_LARGE_STARTUP_BYTES = 10 * 2 ** 30

/** A backend's command line, as a service starts it. */
export interface ServiceCommand {
  readonly name: string
  readonly bin: string
  readonly dir: string
  readonly args: ReadonlyArray<string>
  /** `NAME=value` entries; undefined: the gateway's own. */
  readonly env: ReadonlyArray<string> | undefined
  readonly health: string
  /** 0: the service default. */
  readonly startupMs: number
}

/** What a command builder needs from its service. */
export interface CommandContext {
  readonly modality: string
  /** The catalog entry of a model, unless it runs as an import. */
  readonly spec: (t: Target) => Spec | undefined
  /** The managed (or overridden) executable for name. */
  readonly binary: (life: Life, name: string, t: Target) => Effect.Effect<string, RuntimeFailure>
}

/** The LoRA file a catalog image model applies ("" if none). */
export const imageLoraPath = (spec: Spec | undefined, modelsDir: string): string => {
  const lora = spec?.imageLaunchOptions?.lora
  return lora === undefined ? "" : resolve(join(modelsDir, lora.artifactFilename))
}

/** strconv.FormatFloat(f, 'f', -1, 64) as JS writes the number. */
export const jsNumber = (f: number): string => String(f)

const generationArgs = (g: Generation): Array<string> => {
  const args = ["--sampling-method", g.sampler]
  if (g.sampler === "lcm") args.push("--scheduler", g.scheduler)
  args.push("--steps", String(g.steps), "--cfg-scale", jsNumber(g.cfgScale))
  return args
}

/** The model arguments and every file they name. */
export const imageModelArgs = (
  spec: Spec | undefined,
  dir: string,
  weights: string
): { readonly args: Array<string>; readonly paths: Array<string> } => {
  const p = spec?.imageRuntime
  if (p === undefined) return { args: ["-m", weights], paths: [weights] }
  const at = (name: string) => join(dir, name)
  const a = p.artifacts
  let paths: Array<string>
  let args: Array<string>
  switch (p.kind) {
    case "diffusion-qwen3":
      paths = [at(a.diffusionModel), at(a.vae), at(a.textEncoder)]
      args = ["--diffusion-model", paths[0]!, "--vae", paths[1]!, "--llm", paths[2]!]
      break
    case "diffusion-flux1":
      paths = [at(a.diffusionModel), at(a.vae), at(a.clipL), at(a.t5xxl)]
      args = ["--diffusion-model", paths[0]!, "--vae", paths[1]!, "--clip_l", paths[2]!, "--t5xxl", paths[3]!]
      args.push("--clip-on-cpu")
      break
    default: // checkpoint
      paths = [at(a.diffusionModel)]
      args = ["-m", paths[0]!]
  }
  return { args: [...args, ...generationArgs(p.generation)], paths }
}

/** The environment a process inherits, as `NAME=value` entries (os.Environ). */
export const environ = (): Array<string> =>
  Object.entries(process.env).flatMap(([k, v]) => (v === undefined ? [] : [`${k}=${v}`]))

export const sdServerCommand = (
  c: CommandContext,
  life: Life,
  t: Target,
  host: string,
  port: number,
  weights: string
): Effect.Effect<ServiceCommand, RuntimeFailure> =>
  Effect.gen(function* () {
    const spec = c.spec(t)
    const { args, paths } = imageModelArgs(spec, t.dir, weights)
    const lora = imageLoraPath(spec, t.dir)
    if (lora !== "") paths.push(lora)
    for (const p of paths) if (!fileExists(p)) return yield* failure(`Image artifact not found: ${p}`)
    const found = yield* c
      .binary(life, "sd-server", t)
      .pipe(Effect.mapError((e) => failure(`${t.backend.name} is not installed on this device: ${errorText(e)}`)))
    const bin = resolve(found)
    const o = spec?.imageLaunchOptions
    if (o !== undefined) {
      if (o.diffusionFlashAttention) args.push("--diffusion-fa")
      if (o.prediction !== "") args.push("--prediction", o.prediction)
    }
    args.push("--listen-ip", host, "--listen-port", String(port))
    const env = environ()
    if (process.platform === "linux") {
      const refused = requireSdGPUContract(bin)
      if (refused !== undefined) return yield* refused
      let ld = dirname(bin)
      const v = process.env["LD_LIBRARY_PATH"] ?? ""
      if (v !== "") ld += delimiter + v
      env.push(`LD_LIBRARY_PATH=${ld}`)
    }
    // The budget follows the catalog weight total; other models keep the default.
    const total = spec?.artifacts.reduce((n, a) => n + a.expectedSizeBytes, 0) ?? 0
    const startupMs = total >= IMAGE_LARGE_STARTUP_BYTES ? IMAGE_LARGE_STARTUP_MS : IMAGE_DEFAULT_STARTUP_MS
    return { name: "sd-server", bin, dir: dirname(bin), args, env, health: "/", startupMs }
  })

/**
 * Refuses a Linux sd-server without the LocalBase GPU-pinning contract (TS requireSdGpuContract);
 * CPU fallback is disabled. The program is asked without the gateway's credentials.
 */
export const requireSdGPUContract = (bin: string): RuntimeFailure | undefined => {
  const r = spawnSync(bin, ["--localbase-capabilities"], {
    timeout: 5000,
    env: ChildEnv.cleanRecord(process.env),
    encoding: "utf8"
  })
  if (r.error === undefined && r.status === 0 && (r.stdout ?? "").trim() === "localbase-sd-gpu-pci-v1") return undefined
  return failure(
    "Unsupported Linux sd-server runtime: --require-gpu-pci is required. Install the LocalBase PCI-capable sd-server release or replace the user-managed sd-server. CPU-only fallback is disabled."
  )
}
