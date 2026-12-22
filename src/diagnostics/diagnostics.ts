// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `diagnostics`: a redacted ZIP for bug reports. The manifest holds hardware,
 * configuration shape, models, service, telemetry, log and voice summaries; logs/events.jsonl holds
 * the newest events, redacted again. Each section is reported unavailable rather than failing the
 * bundle. Nothing is created or migrated: the database is read-only.
 */
import { Data, Effect, Option, Result } from "effect"
import { existsSync } from "node:fs"
import { arch as osArch } from "node:os"
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path"
import { crc32, deflateRawSync } from "node:zlib"
import { unfinishedWrite } from "../backup/secrets.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { installation } from "../catalog/download.ts"
import { loadRoot, status as feedStatus } from "../catalog/feed.ts"
import { feedUrlForDiagnostics } from "../catalog/scheduler.ts"
import type { Spec } from "../catalog/spec.ts"
import { GIB } from "../memory/estimate.ts"
import type { HostProvider } from "../memory/host.ts"
import { detectSpecs } from "../memory/specs.ts"
import { diagnosticsEvent } from "../obs/diagnostics.ts"
import { resolveOtelWithEnvironment } from "../obs/otelresolve.ts"
import { snapshot } from "../obs/read.ts"
import { inspectServiceStderr, type StderrSummary } from "../obs/stderr.ts"
import * as R from "../root/root.ts"
import { capabilitiesFor, mismatchJson } from "../runtime/capabilities.ts"
import { observedFit } from "../runtime/fit.ts"
import { publishNew, realDir } from "../safefile/safefile.ts"
import type { Manager as ServiceManager } from "../service/manager.ts"
import { type Config, KINDS } from "../store/config.ts"
import { isBusy, ReadError } from "../store/errors.ts"
import { openReadOnly, type Store } from "../store/handle.ts"
import { Version } from "../version/version.ts"

export const MAX_DIAGNOSTIC_EVENTS = 500
export const MAX_DIAGNOSTIC_LOGS = 2 << 20
export const MAX_DIAGNOSTICS_SOURCE = 5 << 20
export const MAX_DIAGNOSTICS_ZIP = 5 << 20

type Obj = Record<string, unknown>

const available = (data: unknown): Obj => ({ available: true, data })
const unavailable = (code: string): Obj => ({ available: false, error: code })

/**
 * The manifest's code for a database that couldn't be read. An unfinished write says more, and what
 * to do about it, so it wins.
 */
export const databaseProblem = (openFailed: boolean, unfinished: boolean): string =>
  unfinished ? "unfinished_write" : openFailed ? "database_unavailable" : ""

/** The reads a bundle had to go without: the step and the reason, with no paths. */
export class ReadProblems {
  readonly list: Array<Obj> = []
  readonly text: Array<string> = []
  constructor(readonly dir: string) {}

  /** A step with a reason in words of ours, for an error whose text mustn't leave stderr. */
  addReason(step: string, reason: string): void {
    this.list.push({ step, reason })
    this.text.push(step + ": " + reason)
  }

  add(step: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err)
    const reason = isBusy(err) ? "the database is busy" : message.replaceAll(this.dir, "<root>")
    this.addReason(step, reason)
  }
}

/** One file in the archive. */
export interface Entry {
  readonly name: string
  readonly data: Uint8Array
}

/** What collect gathered: the archive's entries, and what the command says beside them. */
export interface Bundle {
  readonly entries: ReadonlyArray<Entry>
  /** The manifest's models data, for the summary printed beside the bundle; undefined without a configuration. */
  readonly models: Obj | undefined
  /** The reads the bundle went without, as "step: reason". */
  readonly problems: ReadonlyArray<string>
  /** Why the database couldn't be opened: for the person running it only, since it can hold a path. */
  readonly databaseErr: unknown
  /** What an unfinished write says to do, or "". */
  readonly unfinished: string
  /** The captured service stderr's size and place, undefined when there is none. */
  readonly serviceStderr: StderrSummary | undefined
}

const DIAGNOSTIC_MANAGER_STATE = /^[A-Za-z0-9._/-]{1,128}$/

/** Whether the service manager's own word for its state may go in a bundle. */
export const diagnosticManagerState = (s: string): boolean => DIAGNOSTIC_MANAGER_STATE.test(s)

/** The newest events that fit the event and byte limits, oldest first. */
export const boundedDiagnosticLogs = (
  raws: ReadonlyArray<string>
): Result.Result<{ readonly chosen: Array<Obj>; readonly size: number }, unknown> => {
  const chosen: Array<Obj> = []
  let size = 0
  for (let i = raws.length - 1; i >= 0; i--) {
    const e = diagnosticsEvent(raws[i] ?? "")
    if (Result.isFailure(e)) return Result.fail(e.failure)
    const n = Buffer.byteLength(JSON.stringify(e.success)) + 1
    if (chosen.length >= MAX_DIAGNOSTIC_EVENTS || size + n > MAX_DIAGNOSTIC_LOGS) break
    chosen.unshift(e.success)
    size += n
  }
  return Result.succeed({ chosen, size })
}

/**
 * The selected or installed catalog models with their provenance, capabilities and memory figure,
 * plus catalog problems and the feed's state.
 */
export const diagnosticModels = (
  dir: string,
  st: Store | undefined,
  cat: Catalog,
  cfg: Config,
  systemGB: number,
  problems: ReadProblems
) =>
  Effect.gen(function* () {
    const selected = new Set<string>()
    const active = new Set<string>()
    for (const k of KINDS) {
      for (const id of cfg.selected[k] ?? []) selected.add(id)
      active.add(cfg.active[k] ?? "")
    }
    const list: Array<Obj> = []
    for (const s of cat.all()) {
      const modelDir = join(dir, "models", s.kind)
      const inst = yield* installation(s, modelDir)
      const complete = inst.complete
      if (!selected.has(s.modelId) && !complete) continue
      const { fit, err } = yield* observedFit(st, cat, s, systemGB)
      if (err !== undefined) problems.add("reading the memory peaks seen for " + s.modelId, err)
      const report = yield* capabilitiesFor(st, cat, s, modelDir)
      list.push(modelEntry(s, cfg, active, complete, fit, report, systemGB))
    }
    const redact = (t: string) => t.replaceAll(dir, "<root>")
    const issues = cat.diagnostics.map((d) => ({
      tier: d.tier,
      file: basename(d.path),
      ...(d.modelId === "" ? {} : { modelId: d.modelId }),
      message: redact(d.message)
    }))
    const status = yield* feedStatus(dir, cat, Date.now())
    const feed: Obj = { ...status }
    if (status.url !== null) feed["url"] = feedUrlForDiagnostics(status.url)
    for (const k of ["problem", "lastError"]) {
      const v = feed[k]
      if (typeof v === "string") feed[k] = redact(v)
    }
    return { models: list, catalogIssues: issues, catalogFeed: feed } as Obj
  })

const modelEntry = (
  s: Spec,
  cfg: Config,
  active: ReadonlySet<string>,
  complete: boolean,
  fit: {
    readonly minVramGb: number
    readonly source: string
    readonly launchShape: string
    readonly fit: string
    readonly observed: { readonly peakBytes: number } | undefined
  },
  report: {
    readonly capabilities: ReadonlyArray<{ readonly id: string; readonly source: string }>
    readonly mismatches: ReadonlyArray<Parameters<typeof mismatchJson>[0]>
    readonly inputModalities: ReadonlyArray<string>
    readonly inputSource: string
    readonly evidence: ReadonlyArray<string>
    readonly runtimeBuild: string
  },
  systemGB: number
): Obj => ({
  id: s.modelId,
  kind: s.kind,
  size: s.size,
  storageGb: s.storageGb,
  trust: s.trust,
  catalogTier: s.tier,
  patchedFields: [...s.patchedFields],
  unsupportedCapabilities: s.unsupportedCapabilities.map((u) => ({ ...u })),
  selected: (cfg.selected[s.kind] ?? []).includes(s.modelId),
  active: active.has(s.modelId),
  complete,
  capabilities: report.capabilities.map((c) => ({ id: c.id, source: c.source })),
  capabilityMismatches: report.mismatches.map(mismatchJson),
  inputModalities: { values: [...report.inputModalities], source: report.inputSource },
  capabilityEvidence: [...report.evidence],
  runtimeBuild: report.runtimeBuild === "" ? null : report.runtimeBuild,
  memory: {
    minimumGb: fit.minVramGb,
    source: fit.source,
    launchShape: fit.launchShape,
    observedPeakBytes: fit.observed === undefined ? null : fit.observed.peakBytes,
    verdict: fit.fit,
    systemMemoryGb: systemGB
  }
})

/**
 * Gathers a bundle for the root dir. A read that fails doesn't stop it: the manifest says what it
 * went without. svc is the command's own service Manager; host is the command's memory: the models'
 * fit is judged against its capacity, the hardware section describes the machine itself.
 */
export const collect = (dir: string, svc: ServiceManager | undefined, host: HostProvider) =>
  Effect.gen(function* () {
    const generatedAt = new Date().toISOString()
    const specs = yield* detectSpecs()
    const systemGB = Math.round(host.topology().systemCapacity / GIB)
    const hardware = available({
      os: specs.osName,
      arch: osArch(),
      cpu: specs.cpuModel,
      gpu: specs.gpuName,
      memoryGb: specs.ramGb,
      vramGb: specs.gpuVramGb
    })
    // The bundle is how a damaged root gets reported, so a read that fails doesn't stop it. It says so.
    const problems = new ReadProblems(dir)
    let st: Store | undefined
    let databaseErr: unknown
    const dbPath = join(dir, "local-base.db")
    if (existsSync(dbPath)) {
      const opened = yield* Effect.result(openReadOnly(dbPath))
      if (Result.isFailure(opened)) {
        databaseErr = opened.failure
        // The step and a word for why; the error itself goes to stderr only, since it can hold a path.
        problems.addReason(
          "opening the database",
          new ReadError({ step: "opening the database", cause: opened.failure, kind: "" }).reason()
        )
      } else {
        st = opened.success
      }
    }
    const store = st
    const finish = store === undefined ? Effect.void : Effect.ignore(store.close)
    return yield* Effect.ensuring(
      gather(dir, store, databaseErr, problems, svc, systemGB, generatedAt, hardware),
      finish
    )
  })

const configurationSection = (st: Store | undefined, haveCatalog: boolean, problems: ReadProblems) =>
  Effect.gen(function* () {
    let cfg: Config | undefined
    let configuration = unavailable("configuration_unavailable")
    if (st !== undefined && haveCatalog) {
      const loaded = yield* Effect.result(st.loadConfig())
      if (Result.isFailure(loaded)) {
        const err = loaded.failure
        if (!(typeof err === "object" && err !== null && "_tag" in err && err._tag === "NotConfiguredError")) {
          problems.add("reading the saved settings", err)
        }
      } else {
        cfg = loaded.success
        const n = /^[+-]?\d+$/.test(cfg.parallel) ? Number(cfg.parallel) : undefined
        const selected: Obj = {}
        const active: Obj = {}
        for (const k of KINDS) {
          selected[k] = [...(cfg.selected[k] ?? [])]
          active[k] = cfg.active[k] ?? ""
        }
        configuration = available({
          contextSize: cfg.ctxSize,
          contextMode: cfg.ctxMode,
          parallel: n ?? cfg.parallel,
          selectedModels: selected,
          activeModels: active
        })
      }
    }
    return { cfg, configuration }
  })

const serviceSection = (dir: string, svc: ServiceManager | undefined) =>
  Effect.gen(function* () {
    let service = unavailable("service_unavailable")
    if (svc !== undefined) {
      const inspected = yield* Effect.result(svc.inspect(new R.Root(dir), false))
      if (Result.isSuccess(inspected)) {
        const ins = inspected.success
        const gw: Obj = { state: ins.gateway.state }
        if (ins.gateway.health !== undefined) gw["health"] = ins.gateway.health
        const ms = ins.service.managerState
        service = available({
          manager: ins.service.manager,
          state: ins.service.state,
          enabled: ins.service.enabled,
          definitionInstalled: ins.service.definitionInstalled,
          managerAvailable: ins.service.managerAvailable,
          managerState: ms !== null && diagnosticManagerState(ms) ? ms : null,
          pid: ins.service.pid,
          uptimeSeconds: ins.service.uptimeSeconds,
          restartCount: ins.service.restartCount,
          gateway: gw
        })
      }
    }
    return service
  })

const observabilitySection = Effect.fn("diagnostics.observabilitySection")(function* (cfg: Config | undefined) {
  if (cfg === undefined) return unavailable("otel_unavailable")
  return yield* resolveOtelWithEnvironment(cfg.otelEndpoint, cfg.otelHeaders, cfg.otelSampleRatio).pipe(
    Effect.match({
      onFailure: () => unavailable("otel_unavailable"),
      onSuccess: (v) =>
        available({
          enabled: v.enabled,
          source: v.enabled ? v.source : "disabled",
          endpoint: v.enabled ? v.displayEndpoint : "",
          sampleRatio: v.sampleRatio
        })
    })
  )
})

/** The newest events, redacted again, and what was captured of the service's stderr. */
const logSection = (dir: string, stderr: StderrSummary | undefined) =>
  Effect.gen(function* () {
    let logs = unavailable("logs_unavailable")
    let logText = ""
    const rootOk = yield* Effect.result(R.open(dir))
    if (Result.isSuccess(rootOk)) {
      const events = yield* Effect.result(snapshot(dir, {}, MAX_DIAGNOSTIC_EVENTS))
      if (Result.isSuccess(events)) {
        const bounded = boundedDiagnosticLogs(events.success.map((e) => e.raw))
        if (Result.isSuccess(bounded)) {
          const { chosen, size } = bounded.success
          const window: Obj = {}
          if (chosen.length > 0) {
            window["oldest"] = chosen[0]?.["timestamp"]
            window["newest"] = chosen[chosen.length - 1]?.["timestamp"]
          }
          const data: Obj = { includedEvents: chosen.length, window, bytes: size }
          if (stderr !== undefined) {
            data["serviceStderr"] = {
              bytes: stderr.bytes,
              archiveBytes: stderr.archiveBytes,
              modifiedAt: stderr.modifiedAt
            }
          }
          logs = available(data)
          logText = chosen.map((e) => JSON.stringify(e) + "\n").join("")
        }
      }
    }
    return { logs, logText }
  })

const gather = (
  dir: string,
  st: Store | undefined,
  databaseErr: unknown,
  problems: ReadProblems,
  svc: ServiceManager | undefined,
  systemGB: number,
  generatedAt: string,
  hardware: Obj
) =>
  Effect.gen(function* () {
    const cat = yield* Effect.option(loadRoot(dir))
    const { cfg, configuration } = yield* configurationSection(st, Option.isSome(cat), problems)

    let models = unavailable("models_unavailable")
    let modelData: Obj | undefined
    if (cfg !== undefined && Option.isSome(cat)) {
      modelData = yield* diagnosticModels(dir, st, cat.value, cfg, systemGB, problems)
      models = available(modelData)
    }

    const service = yield* serviceSection(dir, svc)
    const observability = yield* observabilitySection(cfg)
    const stderr = inspectServiceStderr(dir)
    const { logs, logText } = yield* logSection(dir, stderr)

    let voices = unavailable("voices_unavailable")
    if (st !== undefined) {
      const n = yield* Effect.result(st.countVoices())
      if (Result.isSuccess(n)) voices = available({ customVoices: n.success })
    }

    const manifest: Obj = {
      schemaVersion: 1,
      generatedAt,
      version: Version,
      platform: { os: process.platform, arch: osArch() },
      hardware,
      configuration,
      models,
      service,
      observability,
      logs,
      voices
    }
    // A damaged root is still reported, and says so; the error itself (it can hold a path) is databaseErr.
    const unfinished = yield* unfinishedWrite(dir)
    const code = databaseProblem(databaseErr !== undefined, unfinished !== "")
    if (code !== "") manifest["database"] = unavailable(code)
    if (problems.list.length > 0) manifest["readProblems"] = problems.list
    const entries: Array<Entry> = [
      { name: "manifest.json", data: new TextEncoder().encode(JSON.stringify(manifest, null, 2) + "\n") },
      { name: "logs/events.jsonl", data: new TextEncoder().encode(logText) }
    ]
    const bundle: Bundle = {
      entries,
      models: modelData,
      problems: problems.text,
      databaseErr,
      unfinished,
      serviceStderr: stderr
    }
    return bundle
  })

/** An expected failure of a diagnostics bundle. */
export class DiagnosticsError extends Data.TaggedError("DiagnosticsError")<{ readonly message: string }> {}

const refused = (message: string) => Result.fail(new DiagnosticsError({ message }))

/** Resolves --output, or a fresh name in the working directory . */
export const outputPath = (requested: string, cwd: string = process.cwd()): Result.Result<string, DiagnosticsError> => {
  if (/[\x00\r\n]/.test(requested)) return refused("Diagnostics output path contains invalid characters.")
  let path: string
  if (requested !== "") {
    path = resolve(cwd, requested)
  } else {
    const id = crypto.randomUUID()
    path = join(cwd, `localbase-diagnostics-${Date.now()}-${id}.zip`)
  }
  if (extname(path).toLowerCase() !== ".zip") return refused("Diagnostics output must end in .zip.")
  if (!isAbsolute(path) || path === "/") return refused("Diagnostics output path is invalid.")
  return Result.succeed(path)
}

/** An MS-DOS time and date for a zip header. */
const dosTime = (d: Date): readonly [number, number] => [
  (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
  ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
]

/** A ZIP of the entries, each deflated (level 6), with UTF-8 names. */
export const zipEntries = (entries: ReadonlyArray<Entry>, now: Date = new Date()): Uint8Array => {
  const [time, date] = dosTime(now)
  const parts: Array<Buffer> = []
  const central: Array<Buffer> = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8")
    const data = deflateRawSync(e.data, { level: 6 })
    const crc = crc32(e.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 names
    local.writeUInt16LE(8, 8) // deflate
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(e.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    parts.push(local, name, data)
    const c = Buffer.alloc(46)
    c.writeUInt32LE(0x02014b50, 0)
    c.writeUInt16LE(20, 4)
    c.writeUInt16LE(20, 6)
    c.writeUInt16LE(0x0800, 8)
    c.writeUInt16LE(8, 10)
    c.writeUInt16LE(time, 12)
    c.writeUInt16LE(date, 14)
    c.writeUInt32LE(crc, 16)
    c.writeUInt32LE(data.length, 20)
    c.writeUInt32LE(e.data.length, 24)
    c.writeUInt16LE(name.length, 28)
    c.writeUInt32LE(offset, 42)
    central.push(c, name)
    offset += local.length + name.length + data.length
  }
  const cd = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...parts, cd, end]))
}

/** safefile.realDir in the diagnostics command's words. */
export const secureParent = (dir: string): Effect.Effect<string, DiagnosticsError> =>
  realDir(dir).pipe(
    Effect.mapError((err) =>
      err._tag === "NotAbsoluteError"
        ? new DiagnosticsError({ message: "Secure output parent is invalid." })
        : new DiagnosticsError({ message: "Secure diagnostics directory open failed." })
    )
  )

/**
 * Deflates the entries and publishes the archive without following links or replacing an existing
 * file: a private temporary file in the target directory, hard-linked to the final name. Its size.
 */
export const writeArchive = (path: string, entries: ReadonlyArray<Entry>): Effect.Effect<number, DiagnosticsError> =>
  Effect.gen(function* () {
    const total = entries.reduce((n, e) => n + e.data.length, 0)
    if (total > MAX_DIAGNOSTICS_SOURCE) {
      return yield* new DiagnosticsError({ message: "Diagnostics archive exceeds the uncompressed size limit." })
    }
    const zip = zipEntries(entries)
    if (zip.length > MAX_DIAGNOSTICS_ZIP) {
      return yield* new DiagnosticsError({ message: "Diagnostics archive exceeds the size limit." })
    }
    const parent = yield* secureParent(dirname(path))
    const published = yield* Effect.result(publishNew(parent, basename(path), ".localbase-diagnostics-", zip))
    if (Result.isFailure(published)) {
      const err = published.failure
      if (err._tag === "PublishError") {
        switch (err.step) {
          case "create":
            return yield* new DiagnosticsError({ message: "Secure diagnostics temporary file creation failed." })
          case "write":
            return yield* new DiagnosticsError({ message: "Secure diagnostics archive write failed." })
          case "link":
            return yield* new DiagnosticsError({
              message: "Secure diagnostics archive publication; output already exists failed."
            })
          case "sync":
          // The archive is published, and it is for sharing now, so it goes ahead; only whether its
          // name would survive a crash is unknown.
        }
      } else {
        return yield* new DiagnosticsError({ message: "Secure diagnostics archive write failed." })
      }
    }
    return zip.length
  })
