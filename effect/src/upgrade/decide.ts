// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The decisions an upgrade makes apart from the binary steps (internal/upgrade/decide.go, replace.go):
 * whether the gateway on a root can be upgraded under, whether it is busy, whether this binary can
 * be replaced at all, and how the upgrade ended, in words. The command line composes these with the
 * service, store and audit log.
 */
import { Effect } from "effect"
import * as fs from "node:fs"
import { randomBytes } from "node:crypto"
import { dirname, join } from "node:path"
import { MAX_ANSWER } from "../localhttp/localhttp.ts"
import * as J from "../models/gojson.ts"
import { ApplyError, assetArchive, compare, SmokeFailed, thisPlatform, UpgradeError } from "./upgrade.ts"

/** What runs on this root, for an upgrade's purposes. */
export type GatewayState = "none" | "managed"
export const GATEWAY_NONE: GatewayState = "none"
export const GATEWAY_MANAGED: GatewayState = "managed"

/** The facts the classification decides from, so each refusal can be tested on its own. */
export interface GatewayFacts {
  readonly lockState: string
  readonly lockDetail?: string
  readonly ownerManaged?: boolean
  readonly definitionInstalled?: boolean
  readonly reachable?: boolean
  readonly serviceProgram?: string
  readonly binary?: string
}

/** What runs on this root, or why an upgrade cannot safely restart it (Go's words). */
export const classifyGateway = (f: GatewayFacts): GatewayState | UpgradeError => {
  switch (f.lockState) {
    case "missing":
    case "stale":
      return GATEWAY_NONE
    case "active":
      break
    default: {
      const detail = f.lockDetail !== undefined && f.lockDetail !== "" ? f.lockDetail : "its lock could not be read"
      return new UpgradeError({
        message: `Cannot tell whether a gateway is running on this root: ${detail}. Nothing was changed.`
      })
    }
  }
  if (f.ownerManaged !== true) {
    return new UpgradeError({
      message:
        "A gateway is running on this root in the foreground. Stop it first: this cannot restart what it did not start. Nothing was changed."
    })
  }
  if (f.definitionInstalled !== true || f.reachable !== true) {
    return new UpgradeError({
      message:
        "A gateway is running under the service manager, but the service manager cannot be reached, so it could not be restarted safely. Nothing was changed."
    })
  }
  if ((f.serviceProgram ?? "") !== (f.binary ?? "")) {
    return new UpgradeError({
      message: `The service on this root runs ${f.serviceProgram ?? ""}, not this binary (${f.binary ?? ""}), so this could not restart it safely. Run that one's upgrade. Nothing was changed.`
    })
  }
  return GATEWAY_MANAGED
}

const work = J.struct<{ readonly inFlight: number; readonly queued: number }>("", "struct {...}", {
  inFlight: J.field(J.int("int")),
  queued: J.field(J.int("int"))
})

const answerCodec = J.struct("", "struct {...}", {
  host: J.field(
    J.struct("", "struct {...}", {
      activity: J.field(
        J.struct("", "struct {...}", {
          busy: J.field(J.bool),
          runs: J.field(J.struct("", "struct {...}", { active: J.field(J.int("int")) })),
          LLM: J.field(work),
          STT: J.field(work),
          TTS: J.field(work),
          Image: J.field(work),
          Video: J.field(work)
        })
      )
    })
  )
})

/** Whether the gateway is busy, and with what, in words. */
export interface Activity {
  readonly busy: boolean
  readonly detail: string
}

/**
 * Reads the gateway's answer to /_localbase/host. At most MAX_ANSWER bytes of body are read; anything
 * but a 200 whose body fits and whose first JSON value decodes is "the gateway answered HTTP <status>".
 */
export const parseActivity = (status: number, body: Uint8Array | string): Activity | UpgradeError => {
  const b = typeof body === "string" ? new TextEncoder().encode(body) : body
  const refused = new UpgradeError({ message: `the gateway answered HTTP ${status}` })
  if (status !== 200 || b.length > MAX_ANSWER) return refused
  const r = J.decode(b, answerCodec)
  if (r.err !== undefined) return refused
  const a = r.value.host.activity
  const inFlight = a.LLM.inFlight + a.STT.inFlight + a.TTS.inFlight + a.Image.inFlight + a.Video.inFlight
  const queued = a.LLM.queued + a.STT.queued + a.TTS.queued + a.Image.queued + a.Video.queued
  return { busy: a.busy, detail: `${inFlight} in flight, ${queued} queued, ${a.runs.active} detached runs` }
}

/**
 * {@link parseActivity} of a response, reading at most MAX_ANSWER + 1 bytes of its body.
 */
export const readActivity = async (res: Response): Promise<Activity | UpgradeError> => {
  const chunks: Array<Uint8Array> = []
  let n = 0
  const reader = res.body?.getReader()
  try {
    while (reader !== undefined && n <= MAX_ANSWER) {
      const r = await reader.read()
      if (r.done) break
      chunks.push(r.value)
      n += r.value.length
    }
  } catch {
    return new UpgradeError({ message: `the gateway answered HTTP ${res.status}` })
  } finally {
    await reader?.cancel().catch(() => {})
  }
  return parseActivity(res.status, new Uint8Array(Buffer.concat(chunks)))
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/**
 * Waits for a gateway's work to finish (limitMs, 0 for not at all), and cuts nothing if it does not.
 * sleep is how a second passes between asks.
 */
export const waitIdle = <E, R>(
  ask: Effect.Effect<Activity, E, R>,
  limitMs: number,
  sleep: Effect.Effect<void> = Effect.sleep("1 second")
) =>
  Effect.gen(function* () {
    const deadline = Date.now() + limitMs
    for (;;) {
      const r = yield* Effect.result(ask)
      if (r._tag === "Failure") {
        return yield* new UpgradeError({
          message: `Could not ask the gateway how busy it is: ${errorText(r.failure)}. Nothing was changed. --force goes ahead anyway.`,
          cause: r.failure
        })
      }
      const { busy, detail } = r.success
      if (!busy) return
      if (limitMs <= 0) {
        return yield* new UpgradeError({
          message: `The gateway is busy: ${detail}. Nothing was changed. --wait <seconds> waits for it to finish, and --force goes ahead, cutting that work.`
        })
      }
      if (Date.now() >= deadline) {
        return yield* new UpgradeError({
          message: `The gateway is still busy after waiting: ${detail}. Nothing was changed, and nothing was cut. --force goes ahead, cutting that work.`
        })
      }
      yield* sleep
    }
  }).pipe(Effect.withSpan("upgrade.waitIdle"))

/** What a binary said its version is, if it is one: whatever else it says stays out. */
export const versionForAudit = (v: string): string => (compare(v, "v0.0.0").known ? v : "unknown")

/** How an apply ended, in words from a short list: its failure, or undefined for success. */
export const applyOutcome = (err: unknown): "applied" | "rolled-back" | "smoke-failed" | "failed" => {
  if (err === undefined) return "applied"
  if (err instanceof ApplyError && err.rolledBack) return "rolled-back"
  if (err instanceof SmokeFailed) return "smoke-failed"
  return "failed"
}

/**
 * Refuses a binary `upgrade` cannot replace: one Homebrew installed, one in a directory it can't
 * write, or one with no release for this platform.
 */
export const checkReplaceable = Effect.fn("upgrade.checkReplaceable")(function* (
  binary: string,
  platform: { readonly goos: string; readonly goarch: string } = thisPlatform()
) {
  if (binary.includes("/Cellar/")) {
    return yield* new UpgradeError({
      message: "This was installed by Homebrew. Update it with: brew upgrade local-base"
    })
  }
  const dir = dirname(binary)
  const probe = join(dir, ".local-base-upgrade-probe-" + randomBytes(5).readUIntBE(0, 5).toString())
  const wrote = (() => {
    try {
      fs.closeSync(fs.openSync(probe, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600))
      return true
    } catch {
      return false
    }
  })()
  if (!wrote) {
    return yield* new UpgradeError({
      message: `Cannot write in ${dir}, so this cannot replace the binary there. Nothing was changed.`
    })
  }
  fs.rmSync(probe, { force: true })
  if (assetArchive(platform.goos, platform.goarch) === "") {
    return yield* new UpgradeError({ message: `There are no releases for ${platform.goos}/${platform.goarch}.` })
  }
})
