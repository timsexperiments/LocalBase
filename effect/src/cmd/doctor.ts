// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `doctor` (cmd/localbase/doctor.go): a system health check and the configuration. */
import { Effect, Result } from "effect"
import { loadAccess } from "../auth/access.ts"
import {
  countUnbound,
  issuersOf,
  openSignIn as openSignInOf,
  type UnboundCount,
  unboundNotice,
  unboundTotal
} from "../auth/issuers.ts"
import { loadPolicy } from "../auth/policyStore.ts"
import { unendedSessions } from "../audit/sessions.ts"
import { abandoned } from "../backup/layout.ts"
import { applyEnv } from "../conf/env.ts"
import { publicConfig } from "../conf/conf.ts"
import { type GPUMemory, detectSpecs, gpuMemoryNow, type Specs, specsJson } from "../memory/specs.ts"
import { hardwareStatus } from "../memory/status.ts"
import { formatGB } from "../meta/labels.ts"
import { goStruct } from "../obs/json.ts"
import { resolveOtel } from "../obs/otelresolve.ts"
import { checkRootFiles, startRefusal } from "../obs/rootfiles.ts"
import { inspectServiceStderr } from "../obs/stderr.ts"
import { RESERVE_BYTES } from "../placement/placement.ts"
import * as Store from "../store/store.ts"
import { printableASCII } from "../termsafe/termsafe.ts"
import { format as formatBuild, get as buildInfo } from "../version/version.ts"
import { explainError } from "./busy.ts"
import { type Cmd, inputError, isRecord, shownPath } from "./common.ts"
import type { Env } from "./env.ts"
import { readEnvKeepingProblems } from "./readenv.ts"
import { reportLogOutages } from "./service.ts"
import { errorText } from "../cli/printable.ts"

/** What names no sign-in provider, when there is a provider to choose (undefined: nothing to report). */
export interface Unbound {
  total(): number
  notice(): string
}

/**
 * Before a root's first start on this version the table may not exist yet: nothing to report then,
 * because that start names what it can.
 */
export const unboundBindings = (e: Env): Effect.Effect<Unbound | undefined> =>
  Effect.gen(function* () {
    const cfg = yield* Effect.result(loadAccess(e.root.dir))
    if (cfg._tag === "Failure" || e.store === undefined || issuersOf(cfg.success).length === 0) return undefined
    const left = yield* Effect.result(countUnbound(e.store.sql))
    if (left._tag === "Failure") return undefined
    const c: UnboundCount = left.success
    return { total: () => unboundTotal(c), notice: () => unboundNotice(c) }
  })

/**
 * What anyone who can sign in gets without being named, or "". Anything it can't read is for the
 * commands that use it to report.
 */
export const openSignIn = (e: Env): Effect.Effect<string> =>
  Effect.gen(function* () {
    const cfg = yield* Effect.result(loadAccess(e.root.dir))
    if (cfg._tag === "Failure" || e.store === undefined) return ""
    const policy = yield* Effect.result(loadPolicy(e.store.sql))
    if (policy._tag === "Failure") return ""
    return openSignInOf(cfg.success, policy.success)
  })

/**
 * doctor's GPU lines, with where CPU/GPU placement applies (DESIGN §20): planned against an NVIDIA
 * GPU's free memory, not applicable on unified memory.
 */
export const gpuLines = (s: Specs, gpus: ReadonlyArray<GPUMemory>): Array<string> => {
  const lines = ["GPU: " + s.gpuName]
  if (s.osName === "Windows" && s.nvidiaGpus.length === 0)
    return ["Placement: Windows x64 uses the CPU and system memory."]
  if (s.nvidiaGpus.length > 0) {
    s.nvidiaGpus.forEach((g, i) => {
      const now = gpus[i]
      lines.push(
        now !== undefined
          ? `NVIDIA GPU ${now.index}: ${now.name}, ${formatGB(now.freeBytes)} free of ${formatGB(now.totalBytes)}`
          : `NVIDIA GPU ${i}: ${g.name}, ${formatGB(g.memoryMiB * 2 ** 20)}`
      )
    })
    if (s.nvidiaGpus.length > 1) {
      lines.push(
        `Placement: ${s.nvidiaGpus.length} NVIDIA GPUs; LocalBase places a model on one. Set CUDA_VISIBLE_DEVICES to a single GPU (for example CUDA_VISIBLE_DEVICES=0).`
      )
    } else {
      lines.push(
        "Placement: discrete NVIDIA GPU; models are planned against its free memory (" +
          formatGB(RESERVE_BYTES) +
          " kept free), and what does not fit stays in system memory."
      )
    }
  } else if (s.isAppleSilicon) {
    lines.push(
      `GPU VRAM: ${s.gpuVramGb} GB (Unified Memory)`,
      "Placement: unified memory; the GPU and CPU share it, so placement planning does not apply."
    )
  } else {
    lines.push(`GPU VRAM: ${s.gpuVramGb} GB (Discrete Memory)`, "Placement: no GPU found; models run on the CPU.")
  }
  return lines
}

export const doctorCommand = (): Cmd => ({
  name: "doctor",
  summary: "Run a system health check and print configuration details",
  // A database it can't read is reported, with everything else it can say, and fails the command.
  exitCodeFor: (data) => (isRecord(data) && data["databaseProblem"] !== undefined ? 1 : 0),
  run: (c) =>
    Effect.scoped(
      Effect.gen(function* () {
        const e = yield* readEnvKeepingProblems(c.global.root, { persisted: true })
        yield* applyEnv(e.config).pipe(Effect.mapError(inputError))
        let problem = ""
        if (e.databaseProblem !== undefined) {
          problem = errorText(explainError(e.databaseProblem))
          c.error`Database: ${problem}`
        }
        c.info`LocalBase: ${formatBuild(buildInfo())}`
        const s = yield* detectSpecs()
        c.info`OS: ${s.osName}`
        c.info`CPU: ${s.cpuModel}`
        c.info`RAM: ${s.ramGb} GB`
        for (const l of gpuLines(s, yield* gpuMemoryNow)) c.info`${l}`
        if (problem === "") c.info`Parallel Slots: ${e.config.parallel}`
        const eff = resolveOtel(
          e.config.otelEndpoint,
          e.config.otelHeaders,
          e.config.otelSampleRatio,
          (n) => process.env[n]
        )
        if (Result.isFailure(eff)) return yield* Effect.fail(eff.failure)
        if (eff.success.enabled) {
          c.info`OpenTelemetry: enabled via ${eff.success.source} (${printableASCII(eff.success.displayEndpoint)})`
        } else {
          c.info`OpenTelemetry: disabled`
        }
        c.info`Status: ${hardwareStatus(s)}`
        const data: Record<string, unknown> = { hardware: specsJson(s) }
        if (problem === "") {
          data["configuration"] = publicConfig(e.config, eff.success)
        } else {
          const reason = Store.isBusy(e.databaseProblem) ? "database_busy" : "database_unreadable"
          // The defaults aren't this root's settings, so they aren't given.
          data["databaseProblem"] = { message: problem, reason }
        }
        const left = yield* unboundBindings(e)
        if (left !== undefined && left.total() > 0) {
          c.info`Browser access: ${left.notice()}`
          data["unboundBindings"] = left.total()
        }
        const open = yield* openSignIn(e)
        if (open !== "") {
          c.info`Browser access: ${open}`
          data["openSignIn"] = open
        }
        const outages = yield* reportLogOutages(c, e)
        if (outages.length > 0) data["logOutages"] = outages
        const st = inspectServiceStderr(e.root.dir)
        if (st !== undefined) {
          const archive = st.archiveBytes > 0 ? `; ${st.archiveBytes} bytes in the .1 archive` : ""
          c.info`Service stderr: ${st.bytes} bytes captured at ${st.path} (last written ${st.modifiedAt}${archive}). It holds unredacted gateway crash output; review it before sharing.`
          data["serviceStderr"] = goStruct({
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
          data["unsafeFiles"] = problems.map((p) => goStruct({ path: p.path, problem: p.problem }))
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
          data["leftoverReadCopies"] = copies.left.map((r) => goStruct({ path: r.path, bytes: r.bytes }))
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
