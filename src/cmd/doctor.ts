// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `doctor`: a system health check and the configuration. */
import { Effect, Result } from "effect"
import { loadAccess } from "../auth/access.ts"
import { countUnbound, issuersOf, openSignIn, unboundNotice, unboundTotal } from "../auth/issuers.ts"
import { loadPolicy } from "../auth/policyStore.ts"
import { unendedSessions } from "../audit/sessions.ts"
import { abandoned } from "../backup/layout.ts"
import type { Ctx } from "../cli/cli.ts"
import { applyEnv } from "../conf/env.ts"
import { publicConfig } from "../conf/conf.ts"
import { environment, valueOf } from "../conf/environment.ts"
import { type GPUMemory, detectSpecs, gpuMemoryNow, plannedGpu, type Specs, specsJson } from "../memory/specs.ts"
import { hardwareStatus } from "../memory/status.ts"
import { formatGiB } from "../meta/labels.ts"
import { isObject } from "../shared/guards.ts"
import { struct } from "../shared/json.ts"
import { resolveOtelWithEnvironment } from "../obs/otelresolve.ts"
import { checkRootFiles, startRefusal } from "../obs/rootfiles.ts"
import { inspectServiceStderr } from "../obs/stderr.ts"
import { cannotUse, RESERVE_BYTES } from "../placement/placement.ts"
import { secretsJson, secretsNotices, secretsStatus } from "../secrets/status.ts"
import * as Store from "../store/store.ts"
import { printableASCII } from "../termsafe/termsafe.ts"
import { format as formatBuild, get as buildInfo } from "../version/version.ts"
import { explainError } from "./busy.ts"
import { type Cmd, shownPath } from "./common.ts"
import type { Env } from "./env.ts"
import { readEnvKeepingProblems } from "./readenv.ts"
import { reportLogOutages } from "./service.ts"
import { hasPinnedRuntime } from "../runtime/binaries.ts"
import { unusableGpu } from "../runtime/hostPlacement.ts"
import { missingLibraryLines } from "../runtime/linuxLibraries.ts"
import { errorText } from "../shared/errors.ts"

/**
 * Says what about browser sign-in needs a person: bindings that grant nothing, and what anyone who can sign
 * in gets without being named. What it can't read is for the commands that use it to report. Before a
 * root's first start on this version the bindings table may not exist yet, and that start names what it can.
 */
export const reportBrowserAccess = (c: Ctx, e: Env) =>
  Effect.gen(function* () {
    const found: { unboundBindings?: number; openSignIn?: string } = {}
    const access = yield* Effect.result(loadAccess(e.root.dir))
    if (Result.isFailure(access) || e.store === undefined) return found
    if (issuersOf(access.success).length > 0) {
      const unbound = Result.getOrUndefined(yield* Effect.result(countUnbound(e.store.sql)))
      if (unbound !== undefined && unboundTotal(unbound) > 0) {
        c.info`Browser access: ${unboundNotice(unbound)}`
        found.unboundBindings = unboundTotal(unbound)
      }
    }
    const policy = yield* Effect.result(loadPolicy(e.store.sql))
    const open = Result.isSuccess(policy) ? openSignIn(access.success, policy.success) : ""
    if (open !== "") {
      c.info`Browser access: ${open}`
      found.openSignIn = open
    }
    return found
  })

/**
 * doctor's GPU lines, with where CPU/GPU placement applies: planned against an NVIDIA
 * GPU's free memory, not applicable on unified memory. `unusable` names a GPU the installed engine can't use.
 */
export const gpuLines = (s: Specs, gpus: ReadonlyArray<GPUMemory>, unusable?: string): Array<string> => {
  const lines = ["GPU: " + s.gpuName]
  if (s.osName === "Windows" && s.nvidiaGpus.length === 0)
    return ["Placement: Windows x64 uses the CPU and system memory."]
  if (s.nvidiaGpus.length > 0) {
    s.nvidiaGpus.forEach((g, i) => {
      const now = gpus[i]
      lines.push(
        now !== undefined
          ? `NVIDIA GPU ${now.index}: ${now.name}, ${formatGiB(now.freeBytes)} free of ${formatGiB(now.totalBytes)}`
          : `NVIDIA GPU ${i}: ${g.name}, ${formatGiB(g.memoryMiB * 2 ** 20)}`
      )
    })
    const planned = plannedGpu(gpus)
    if (gpus.length > 0 && planned === undefined) {
      lines.push(
        "Placement: CUDA_VISIBLE_DEVICES names no GPU here, so chat models run on the CPU. Set it to a GPU's number or UUID."
      )
    } else if (unusable !== undefined) {
      lines.push(`Placement: chat, embedding and transcription models run on the CPU. ${cannotUse(unusable)}`)
    } else if (s.nvidiaGpus.length > 1) {
      lines.push(
        `Placement: LocalBase uses only one GPU${planned === undefined ? "" : `, GPU ${planned.index}`}. To use another, set CUDA_VISIBLE_DEVICES to its number or UUID.`
      )
    } else {
      lines.push(
        "Placement: discrete NVIDIA GPU; models are planned against its free memory (" +
          formatGiB(RESERVE_BYTES) +
          " kept free), and what does not fit stays in system memory."
      )
    }
  } else if (s.isAppleSilicon) {
    lines.push(
      `GPU VRAM: ${s.gpuVramGb} GiB (Unified Memory)`,
      "Placement: unified memory; the GPU and CPU share it, so placement planning does not apply."
    )
  } else {
    lines.push(`GPU VRAM: ${s.gpuVramGb} GiB (Discrete Memory)`, "Placement: no GPU found; models run on the CPU.")
  }
  return lines
}

export const doctorCommand = (): Cmd => ({
  name: "doctor",
  summary: "Run a system health check and print configuration details",
  // A database it can't read is reported, with everything else it can say, and fails the command.
  exitCodeFor: (data) => (isObject(data) && data["databaseProblem"] !== undefined ? 1 : 0),
  run: (c) =>
    Effect.scoped(
      Effect.gen(function* () {
        const e = yield* readEnvKeepingProblems(c.global.root, true)
        yield* applyEnv(e.config)
        let problem = ""
        if (e.databaseProblem !== undefined) {
          problem = errorText(explainError(e.databaseProblem))
          c.error`Database: ${problem}`
        }
        c.info`LocalBase: ${formatBuild(buildInfo())}`
        const s = yield* detectSpecs()
        c.info`OS: ${s.osName}`
        c.info`CPU: ${s.cpuModel}`
        c.info`RAM: ${s.ramGb} GiB`
        const gpus = yield* gpuMemoryNow
        const engine = { runtimesDir: e.root.runtimesDir, llamaServer: yield* valueOf(environment.llamaServer) }
        // Windows has no Vulkan engine.
        const unusable = s.osName === "Windows" ? undefined : (yield* unusableGpu(engine, gpus))?.name
        for (const l of gpuLines(s, gpus, unusable)) c.info`${l}`
        if (problem === "") c.info`Parallel Slots: ${e.config.parallel}`
        const telemetry = yield* resolveOtelWithEnvironment(
          e.config.otelEndpoint,
          e.config.otelHeaders,
          e.config.otelSampleRatio
        )
        if (telemetry.enabled) {
          c.info`OpenTelemetry: enabled via ${telemetry.source} (${printableASCII(telemetry.displayEndpoint)})`
        } else {
          c.info`OpenTelemetry: disabled`
        }
        c.info`Status: ${hardwareStatus(s, unusable)}`
        const data: Record<string, unknown> = { hardware: specsJson(s) }
        if (process.platform === "linux" && (hasPinnedRuntime("llama-server") || hasPinnedRuntime("whisper-server"))) {
          const missing = missingLibraryLines()
          for (const line of missing) c.info`Runtimes: ${line}`
          if (missing.length > 0) data["missingLibraries"] = missing
        }
        if (problem === "") {
          data["configuration"] = publicConfig(e.config, telemetry)
        } else {
          const reason = Store.isBusy(e.databaseProblem) ? "database_busy" : "database_unreadable"
          // The defaults aren't this root's settings, so they aren't given.
          data["databaseProblem"] = { message: problem, reason }
        }
        Object.assign(data, yield* reportBrowserAccess(c, e))
        const secrets = yield* Effect.result(secretsStatus(e.root.dir, e.store))
        if (Result.isSuccess(secrets)) {
          for (const line of secretsNotices(secrets.success)) c.info`Stored secrets: ${line}`
          data["storedSecrets"] = secretsJson(secrets.success)
        }
        const outages = yield* reportLogOutages(c, e)
        if (outages.length > 0) data["logOutages"] = outages
        const st = inspectServiceStderr(e.root.dir)
        if (st !== undefined) {
          const archive = st.archiveBytes > 0 ? `; ${st.archiveBytes} bytes in the .1 archive` : ""
          c.info`Service stderr: ${st.bytes} bytes captured at ${st.path} (last written ${st.modifiedAt}${archive}). It holds unredacted gateway crash output; review it before sharing.`
          data["serviceStderr"] = struct({
            path: st.path,
            bytes: st.bytes,
            modifiedAt: st.modifiedAt,
            archiveBytes: st.archiveBytes
          })
        }
        const problems = yield* checkRootFiles(e.root.dir)
        if (problems.length > 0) {
          for (const p of problems) c.info`Unsafe file: ${p.message}`
          let line = "The gateway will not start until these are fixed."
          const since = yield* startRefusal(e.root.dir)
          if (since !== undefined) {
            line = `The gateway has been refusing to start since ${since.since}, and a service manager keeps retrying it. It will not start until these are fixed.`
            data["startRefusedSince"] = since.since
          }
          c.info`${line}`
          data["unsafeFiles"] = problems.map((p) => struct({ path: p.path, problem: p.problem }))
        }
        const leftFiles = abandoned(e.root.dir)
        if (leftFiles.length > 0) {
          for (const path of leftFiles) {
            c.info`An interrupted backup or restore left private files at ${path}. They may hold secrets. To delete them: rm -rf '${path}'`
          }
          data["interruptedWorkingFiles"] = leftFiles
        }
        // Copies a running command still holds aren't named: that command removes its own.
        const copies = yield* Store.readCopies(e.root.dir)
        if (copies.left.length > 0) {
          for (const copied of copies.left) {
            const shown = shownPath(copied.path)
            c.info`An interrupted read left a private copy of this root's database at ${shown} (${copied.bytes} bytes). It may hold secrets. To delete it: rm -rf ${shown}`
          }
          data["leftoverReadCopies"] = copies.left.map((r) => struct({ path: r.path, bytes: r.bytes }))
        }
        const n = yield* unendedSessions(e.root.dir)
        if (n > 0) {
          c.info`${n} sessions could not be ended; run \`local-base access sessions revoke --all\`.`
          data["unendedSessions"] = n
        }
        return data
      })
    )
})
