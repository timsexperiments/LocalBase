// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Model import, backend selection, backend registration and auth profiles (cmd/localbase/imports.go,
 * DESIGN §12): `models import|backend|inspect|export|add-definition|delete`, `backends` and
 * `auth-profiles`. These commands are Go additions; TS has no equivalent.
 */
import { Effect, Option, Result } from "effect"
import { readFileSync, readSync } from "node:fs"
import type { Result as Imported } from "../acquire/acquire.ts"
import { fetchPlan } from "../acquire/fetch.ts"
import { marshalPlan, type Progress } from "../acquire/plan.ts"
import { loadProfiles, type Profile, publicProfile, removeProfile, saveProfile } from "../acquire/profiles.ts"
import { resolve } from "../acquire/resolve.ts"
import {
  add as addBackend,
  decodeDefinition,
  marshalDefinition,
  marshalDefinitionIndent,
  remove as removeBackend
} from "../backends/definition.ts"
import { assess, type Finding, findingCodec } from "../backends/detect.ts"
import { hostCodec, installLabel, installOf, probeAccelerators } from "../backends/host.ts"
import { MODE_MANUAL, recommend, recommendationCodec, type Selection, selectionCodec } from "../backends/routing.ts"
import type { Registry } from "../backends/definition.ts"
import { type Ctx, inputf, InputError } from "../cli/cli.ts"
import { Lines } from "../cli/printable.ts"
import { withOperation } from "../lease/lease.ts"
import { type Library, NotFoundError, open as openLibraryAt } from "../library/library.ts"
import { bytesText } from "../memory/gib.ts"
import * as J from "../models/gojson.ts"
import type { Inspection } from "../models/inspect.ts"
import {
  exportModel,
  HASH_AUTHORITATIVE,
  HASH_USER,
  known,
  type Model,
  modelCodec,
  parseDefinition,
  TASKS,
  validate as validateModel,
  variantCodec
} from "../models/model.ts"
import { rawJSON } from "../obs/json.ts"
import { goQuote, printableASCII } from "../termsafe/termsafe.ts"
import { type Cmd, withEnv } from "./common.ts"
import { type Env, storeOf } from "./env.ts"
import { commandError } from "./errors.ts"
import { hubToken } from "./hubcmd.ts"

/** The root's library: its models joined with this device's backends (Go's openLibrary). */
export const openLibrary = (e: Env) =>
  Effect.flatMap(probeAccelerators({}), (acc) => openLibraryAt(e.root, storeOf(e), e.catalog, acc))

/** A command that runs with the root's library (Go's withLibrary). */
export const withLibrary = <A, E, R>(run: (c: Ctx, e: Env, l: Library) => Effect.Effect<A, E, R>) =>
  withEnv((c, e) => Effect.flatMap(openLibrary(e), (l) => run(c, e, l)))

/** An option the TS schema requires, with zod's message (Go's required, in access.go). */
export const required = (c: Ctx, option: string, field: string): Effect.Effect<string, InputError> =>
  c.has(option)
    ? Effect.succeed(c.string(option))
    : Effect.fail(inputf(`${field}: Invalid input: expected string, received undefined`))

/** Go's %-Ns: left-justified in n runes. */
export const padRight = (s: string, n: number): string => s + " ".repeat(Math.max(0, n - [...s].length))

const strings = J.slice(J.string)
const raw = <A>(a: A, codec: J.Codec<A>) => rawJSON(J.marshal(a, codec))

/** Explains which backend runs a model, with every option. */
export const printSelection = (c: Ctx, s: Selection, reg: Registry): void => {
  if (s.unavailable) c.info`Backend: ${s.backendId} (manual, no longer registered; choose a replacement)`
  else if (s.backendId === "") {
    c.info`Backend: none selected. Select a backend to run this model: local-base models backend <id> --set <backend>`
  } else {
    c.info`Backend: ${s.backendId} (${s.mode}, ${s.finding?.rating ?? ""})`
    for (const r of s.finding?.reasons ?? []) c.info`  - ${r.message}`
    for (const w of s.finding?.warnings ?? []) c.info`  ! ${w.message}`
    if (s.downloadBytes > 0) c.info`  ! downloading them needs ${bytesText(s.downloadBytes)}`
  }
  if (s.mode === MODE_MANUAL && s.recommendation.backendId !== "" && s.recommendation.backendId !== s.backendId) {
    c.info`Automatic choice on this device would be ${s.recommendation.backendId}.`
  }
  c.info`Options:`
  for (const o of s.recommendation.options) {
    const mark = o.backendId === s.backendId ? "*" : " "
    const d = reg.get(o.backendId)
    const name = d !== undefined ? d.name + " [" + d.id + "]" : o.backendId
    const detail = o.reasons[0] !== undefined ? ": " + o.reasons[0].message : ""
    c.info` ${mark} ${padRight(name, 48)} ${padRight(o.rating, 12)} ${o.install}${detail}`
  }
}

const notInCatalog = (id: string) => inputf(`model ${goQuote(id)} is not in the catalog or imported`)

/** The library's NotFoundError as bad input. */
const orNotFound = <A, E, R>(id: string, eff: Effect.Effect<A, E, R>) =>
  Effect.catchIf(
    eff,
    (err): err is E & NotFoundError => err instanceof NotFoundError,
    () => Effect.fail(notInCatalog(id))
  )

const TIMED_OUT =
  "The import took too long and was stopped. Run it again to resume it. To allow longer, run: local-base configure --import-deadline-hours <hours>"

export const modelsImportCommand = (): Cmd => ({
  name: "import",
  summary: "Import a model from Hugging Face, a URL or a local file",
  usage: "<source>",
  minArgs: 1,
  maxArgs: 1,
  examples: [
    "local-base models import hf:Qwen/Qwen3-0.6B-GGUF --file Qwen3-0.6B-Q8_0.gguf",
    "local-base models import https://example.com/model.gguf --auth-profile vendor --task chat --yes",
    "local-base models import ./model.gguf --task embeddings"
  ],
  options: [
    {
      name: "file",
      value: "<path>",
      repeatable: true,
      help: "Hugging Face: the file(s) to import; companions are added"
    },
    { name: "revision", value: "<rev>", help: "Hugging Face branch, tag or commit (resolved to a commit)" },
    { name: "sha256", value: "<hex>", help: "A checksum you trust for a single file; a mismatch stops the import" },
    { name: "auth-profile", value: "<id>", help: "Send this auth profile's headers to its origins" },
    {
      name: "task",
      value: "<task>",
      help: "What the model does, when the source does not say (" + TASKS.join(", ") + ")"
    },
    { name: "backend", value: "<id|auto>", help: "Backend to run it with on this device (default: automatic)" },
    { name: "id", value: "<model-id>", help: "Model id (default: derived from the file name)" },
    { name: "name", value: "<name>", help: "Display name" },
    { name: "allow-http", bool: true, help: "Allow a plain HTTP source (insecure transport)" },
    {
      name: "allow-private",
      bool: true,
      help: "Allow a source at a private address, such as a LAN mirror, for this import"
    },
    { name: "yes", alias: "y", bool: true, help: "Confirm a custom-source download after reading its warning" },
    { name: "dry-run", bool: true, help: "Resolve and show the plan without downloading" }
  ],
  run: withLibrary((c, e, l) =>
    Effect.gen(function* () {
      const backend = c.string("backend")
      if (backend !== "" && backend !== "auto" && l.registry.get(backend) === undefined) {
        return yield* inputf(`backend ${goQuote(backend)} is not registered (see local-base backends list)`)
      }
      const task = c.string("task")
      if (task !== "" && !TASKS.includes(task)) return yield* inputf(`task must be one of ${TASKS.join(", ")}`)
      const allowPrivate = c.bool("allow-private") || (yield* storeOf(e).privateImportsAllowed())
      const plan = yield* resolve(e.root.dir, {
        source: c.args[0] ?? "",
        files: c.strings("file"),
        revision: c.string("revision"),
        sha256: c.string("sha256"),
        authProfile: c.string("auth-profile"),
        allowPrivate,
        allowLocal: true,
        onHost: true,
        confirmed: c.bool("yes"),
        allowHttp: c.bool("allow-http"),
        id: c.string("id"),
        name: c.string("name"),
        task,
        hfToken: hubToken(e.config)
      })
      c.info`Source: ${plan.display}`
      if (plan.revision !== "") c.info`Revision: ${plan.revision}`
      for (const w of plan.warnings) c.info`Warning: ${w.text}`
      if (plan.choices.length > 0) {
        if (c.bool("dry-run")) {
          c.info`Choose one weight file with --file from ${plan.choices.join(", ")}`
          return { plan: rawJSON(marshalPlan(plan)), status: "choose_file", recommendation: null }
        }
        return yield* inputf(
          `the repository has several weight files; choose one with --file: ${plan.choices.join(", ")}`
        )
      }
      for (const f of plan.files) {
        const size = f.sizeBytes > 0 ? bytesText(f.sizeBytes) : "size unknown"
        const trust =
          f.hashTrust === HASH_AUTHORITATIVE
            ? "publisher checksum"
            : f.hashTrust === HASH_USER
              ? "your checksum"
              : "checksum computed after download (identity only)"
        c.info`  ${f.filename} (${f.role}, ${size}, ${trust})`
      }
      if (plan.sizeKnown) c.info`Total: ${bytesText(plan.totalBytes)}`
      const preview = l.preview(plan)
      if (backend !== "" && backend !== "auto") c.info`Backend: ${backend} (your choice)`
      else if (preview.backendId !== "") {
        c.info`Backend: ${preview.backendId} (automatic, from the source's metadata; checked again after download)`
      } else {
        c.info`Backend: none detected yet. The import can finish without one; choose one later with local-base models backend.`
      }
      const out: Record<string, unknown> = {
        plan: rawJSON(marshalPlan(plan)),
        recommendation: raw(preview, recommendationCodec)
      }
      if (c.bool("dry-run")) {
        const status = plan.custom && !c.bool("yes") ? "confirm_source" : !plan.task ? "choose_task" : "planned"
        if (status === "confirm_source")
          c.info`Source not contacted. After reviewing the URL, use --yes --dry-run to request metadata.`
        if (!plan.task) c.info`Choose --task before importing.`
        return { ...out, status, unchecked: ["file_contents", "runtime", "memory_admission", "inference"] }
      }
      if (plan.custom && !c.bool("yes")) {
        return yield* inputf("this is a custom source; read the warning above and re-run with --yes to download it")
      }
      if (plan.task === "") {
        return yield* inputf(`the source does not say what the model does; choose --task (${TASKS.join(", ")})`)
      }
      const deadline = yield* l.importLimits(plan)
      let last = ""
      const progress = (p: Progress) => {
        if (c.global.json) return
        if (p.note !== "") {
          c.error`${p.note}`
          return
        }
        const line =
          p.total > 0 ? `${p.phase} ${p.file} ${Math.floor((p.done * 100) / p.total)}%` : `${p.phase} ${p.file}`
        if (line !== last) {
          c.error`${line}`
          last = line
        }
      }
      // Go's one deadline context, shared by prepare, fetch and publish. Only a fetch the deadline
      // stops says TIMED_OUT; prepare or publish waiting past it for the root fail with the
      // context's own error, as Go's underLease returns ctx.Err().
      const ends = Date.now() + deadline
      const left = () => Math.max(0, ends - Date.now())
      const deadlineExceeded = commandError("context deadline exceeded")
      const prepared = yield* Effect.timeoutOption(l.prepareImport(plan), left())
      if (Option.isNone(prepared)) return yield* deadlineExceeded
      // Only publishing holds the root: a download can take hours.
      const fetched = yield* Effect.timeoutOption(fetchPlan(e.root.dir, plan, progress), left())
      if (Option.isNone(fetched)) return yield* commandError(TIMED_OUT)
      // Once publishing has the root it finishes (Go's SaveImport runs without the cancel), and a
      // deadline that passes meanwhile must not hide the finished import: done hears of it.
      let finished: { result: Imported; selection: Selection } | undefined
      const published = yield* Effect.timeoutOption(
        l.jobs.publishImport(fetched.value, plan, backend, (result, selection) => {
          finished = { result, selection }
        }),
        left()
      )
      const done = Option.isSome(published) ? published.value : finished
      if (done === undefined) return yield* deadlineExceeded
      const { result: res, selection: sel } = done
      if (backend !== "" && backend !== "auto") yield* e.audit.backendChanged("import", res.model.id, backend)
      yield* e.audit.change("imports", "import", "model", res.model.id)
      c.info`Imported ${res.model.id} into ${res.dir}.`
      c.info`Downloading a model does not prove it runs; the backend below starts it on first use.`
      printSelection(c, sel, l.registry)
      out["model"] = raw(res.model, modelCodec)
      out["selection"] = raw(sel, selectionCodec)
      return out
    })
  )
})

export const modelsBackendCommand = (): Cmd => ({
  name: "backend",
  summary: "Show or choose the backend that runs a model on this device",
  usage: "<modelId>",
  minArgs: 1,
  maxArgs: 1,
  options: [
    {
      name: "set",
      value: "<backend>",
      help: "Run the model with this registered backend (overrides detection on this device)"
    },
    { name: "variant", value: "<variant>", help: "With --set: the variant to run" },
    { name: "auto", bool: true, help: "Reset to automatic selection" }
  ],
  run: withLibrary((c, e, l) =>
    Effect.gen(function* () {
      const id = c.args[0] ?? ""
      if (c.has("set") && c.bool("auto")) return yield* inputf("use either --set or --auto")
      const s = yield* orNotFound(
        id,
        c.has("set")
          ? l.setBackend(id, c.string("set"), c.string("variant"))
          : c.bool("auto")
            ? l.resetBackend(id)
            : Effect.flatMap(l.get(id), (en) => l.selection(en))
      )
      if (c.has("set")) yield* e.audit.backendChanged("set", id, c.string("set"))
      else if (c.bool("auto")) yield* e.audit.backendChanged("reset", id, "")
      printSelection(c, s, l.registry)
      return { modelId: id, selection: raw(s, selectionCodec) }
    })
  )
})

/** Go's map[string]models.Inspection: keys sorted, fields untagged. */
const inspectionsJSON = (ins: ReadonlyMap<string, Inspection>) =>
  rawJSON(
    "{" +
      [...ins.keys()]
        .sort()
        .map((k) => {
          const i = ins.get(k)
          if (i === undefined) return ""
          return `${J.quote(k)}:{"Variant":${J.marshal(i.variant, variantCodec)},"Missing":${J.marshal(i.missing, strings)},"Problems":${J.marshal(i.problems, strings)}}`
        })
        .join(",") +
      "}"
  )

export const modelsInspectCommand = (): Cmd => ({
  name: "inspect",
  summary: "Read a model's files and rate it against every backend",
  usage: "<modelId>",
  minArgs: 1,
  maxArgs: 1,
  run: withLibrary((c, _e, l) =>
    Effect.gen(function* () {
      const id = c.args[0] ?? ""
      const en = yield* orNotFound(id, l.get(id))
      const ins = l.inspect(en)
      const fact = (name: string, isKnown: boolean, value: string | number, source: string) => {
        if (isKnown) c.info`  ${padRight(name, 14)} ${value} (${source})`
        else c.info`  ${padRight(name, 14)} unknown`
      }
      for (const v of en.model.variants) {
        const inn = ins.get(v.id)
        c.info`Variant ${v.id}:`
        if (inn === undefined) continue
        const iv = inn.variant
        fact("format", known(iv.format), iv.format.value, iv.format.source)
        fact("architecture", known(iv.architecture), iv.architecture.value, iv.architecture.source)
        fact("precision", known(iv.precision), iv.precision.value, iv.precision.source)
        fact("context", known(iv.contextLength), iv.contextLength.value, iv.contextLength.source)
        if (inn.missing.length > 0) c.info`  missing files: ${inn.missing.join(", ")}`
        for (const p of inn.problems) c.info`  problem: ${p}`
      }
      const host = l.host()
      const rec = recommend(l.registry, en.model, host, ins)
      c.info`Automatic choice: ${rec.backendId === "" ? "none" : rec.backendId + " (" + rec.variantId + ")"}`
      // Every variant against every backend, for review.
      const findings: Array<Finding> = []
      for (const v of en.model.variants) {
        const inn = ins.get(v.id)
        c.info`Variant ${v.id}:`
        if (inn === undefined) continue
        for (const d of l.registry.all()) {
          const f = assess(en.model, inn.variant, d, host, inn.missing)
          findings.push(f)
          c.info`  ${padRight(d.id, 30)} ${padRight(f.rating, 12)} ${f.reasons.map((r) => r.code).join(",")}`
        }
      }
      return {
        model: raw(en.model, modelCodec),
        inspections: inspectionsJSON(ins),
        recommendation: raw(rec, recommendationCodec),
        findings: raw(findings, J.slice(findingCodec)),
        host: { os: host.os, arch: host.arch, accelerators: raw(host.accelerators, strings) }
      }
    })
  )
})

export const modelsExportCommand = (): Cmd => ({
  name: "export",
  summary: "Print a model definition (no device choices, no credentials)",
  usage: "<modelId>",
  minArgs: 1,
  maxArgs: 1,
  run: withLibrary((c, _e, l) =>
    Effect.gen(function* () {
      const id = c.args[0] ?? ""
      const en = yield* Effect.mapError(l.get(id), () => notInCatalog(id))
      if (!c.global.json) c.info`${new Lines(exportModel(en.model))}`
      return { model: raw(en.model, modelCodec) }
    })
  )
})

/**
 * Adds a model definition exported elsewhere (models export). Only the definition travels: its
 * files are downloaded separately, and backend choices are never part of it, so the model starts in
 * automatic mode on this device.
 */
export const modelsAddDefinitionCommand = (): Cmd => ({
  name: "add-definition",
  summary: "Add a model definition exported by models export",
  usage: "<file.json>",
  minArgs: 1,
  maxArgs: 1,
  run: withLibrary((c, e, l) =>
    Effect.gen(function* () {
      const file = c.args[0] ?? ""
      let b: Uint8Array
      try {
        b = readFileSync(file)
      } catch {
        return yield* inputf(`unable to read ${file}`)
      }
      const parsed = parseDefinition(b)
      if ("error" in parsed) return yield* inputf(`not a model definition: ${parsed.error}`)
      const problem = validateModel(parsed.model)
      if (problem !== undefined) return yield* inputf(`invalid model definition: ${problem}`)
      if (Result.isSuccess(yield* Effect.result(l.get(parsed.model.id)))) {
        return yield* inputf(`a model with id ${parsed.model.id} already exists here`)
      }
      // The model as stored: its origin is "import" (Go sets it on the model it prints).
      const m: Model = yield* l.addDefinition(parsed.model)
      const en = yield* l.get(m.id)
      const sel = yield* l.selection(en)
      yield* e.audit.change("imports", "add-definition", "model", m.id)
      c.info`Added ${m.id}. Its files are not downloaded; backend selection on this device is automatic.`
      printSelection(c, sel, l.registry)
      return { model: raw(m, modelCodec), selection: raw(sel, selectionCodec) }
    })
  )
})

export const modelsDeleteCommand = (): Cmd => ({
  name: "delete",
  summary: "Delete an imported model and its files",
  usage: "<modelId>",
  minArgs: 1,
  maxArgs: 1,
  options: [{ name: "yes", alias: "y", bool: true, help: "Confirm" }],
  run: withLibrary((c, e, l) =>
    Effect.gen(function* () {
      const id = c.args[0] ?? ""
      const got = yield* Effect.result(l.get(id))
      if (Result.isFailure(got) || !got.success.imported) {
        return yield* inputf(
          `${goQuote(id)} is not an imported model (catalog models are removed with their files from the models directory)`
        )
      }
      const en = got.success
      if (!c.bool("yes")) return yield* inputf(`this deletes ${en.dir}; re-run with --yes`)
      yield* withOperation(e.root.dir, "uninstall model", l.deleteImported(en))
      yield* e.audit.change("imports", "delete", "model", id)
      c.info`Deleted ${id}.`
      return { deleted: id }
    })
  )
})

export const backendsCommand = (): Cmd => ({
  name: "backends",
  summary: "List and register model backends",
  sub: [
    {
      name: "list",
      summary: "List registered backends and their state on this device",
      run: withLibrary((c, _e, l) =>
        Effect.sync(() => {
          const out = l.registry.all().map((d) => {
            const h = l.host()
            c.info`${padRight(d.id, 30)} ${padRight(d.builtIn ? "built-in" : "custom", 10)} ${padRight(installLabel(h, d.id), 40)} ${d.tasks.join(",")}`
            return {
              id: d.id,
              name: d.name,
              engine: d.engine,
              builtIn: d.builtIn,
              install: installOf(h, d.id),
              installLabel: installLabel(h, d.id),
              automatic: d.automatic === undefined || d.automatic,
              automaticTasks: raw(d.automaticTasks, strings),
              tasks: raw(d.tasks, strings),
              adapter: d.adapter
            }
          })
          const skipped = l.registry.skipped()
          for (const d of skipped) c.info`Skipped: ${d}`
          c.info`Accelerators on this device: ${l.host().accelerators.join(", ")}`
          return {
            backends: out,
            skipped: skipped.length === 0 ? null : skipped,
            host: raw(l.host(), hostCodec)
          }
        })
      )
    },
    {
      name: "show",
      summary: "Show a backend definition",
      usage: "<backendId>",
      minArgs: 1,
      maxArgs: 1,
      run: withLibrary((c, _e, l) =>
        Effect.gen(function* () {
          const id = c.args[0] ?? ""
          const d = l.registry.get(id)
          if (d === undefined) return yield* inputf(`backend ${goQuote(id)} is not registered`)
          if (!c.global.json) c.info`${new Lines(marshalDefinitionIndent(d))}`
          return { backend: rawJSON(marshalDefinition(d)), builtIn: d.builtIn, install: installOf(l.host(), d.id) }
        })
      )
    },
    {
      name: "add",
      summary: "Register a custom backend from a definition file",
      options: [{ name: "file", value: "<definition.json>", help: "A localbase.backend/v1 definition" }],
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          const path = yield* required(c, "file", "file")
          let b: Uint8Array
          try {
            b = readFileSync(path)
          } catch {
            return yield* inputf(`unable to read ${path}`)
          }
          const decoded = decodeDefinition(b)
          if ("error" in decoded) return yield* inputf(`invalid backend definition: ${decoded.error}`)
          const d = decoded.definition
          const added = yield* Effect.result(withOperation(e.root.dir, "register backend", addBackend(e.root.dir, d)))
          if (Result.isFailure(added)) return yield* inputf(added.failure.message)
          yield* e.audit.backendRegistered(d.id)
          c.info`Registered backend ${d.id}. LocalBase starts ${d.launch?.command ?? ""} only when a model you chose it for runs.`
          return { backend: rawJSON(marshalDefinition(d)) }
        })
      )
    },
    {
      name: "remove",
      summary: "Unregister a custom backend",
      usage: "<backendId>",
      minArgs: 1,
      maxArgs: 1,
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          const id = c.args[0] ?? ""
          const removed = yield* withOperation(e.root.dir, "register backend", removeBackend(e.root.dir, id))
          if (removed) {
            yield* e.audit.backendRemoved(id)
            c.info`Removed ${id}. Models set to it keep that choice and show it as unavailable.`
          } else {
            c.info`${id} is not a registered custom backend.`
          }
          return { removed }
        })
      )
    }
  ]
})

/** The first line of stdin, up to 32 KiB, without its line ending; undefined when there is none. */
const stdinLine = (): string | undefined => {
  const buf = Buffer.alloc(32 << 10)
  let n = 0
  try {
    for (;;) {
      const got = readSyncSafe(buf, n)
      if (got <= 0) break
      n += got
      if (buf.subarray(0, n).includes(0x0a) || n >= buf.length) break
    }
  } catch {
    return undefined
  }
  const text = buf.subarray(0, n).toString("utf8")
  const nl = text.indexOf("\n")
  return (nl >= 0 ? text.slice(0, nl) : text).replace(/[\r\n]+$/, "")
}

const readSyncSafe = (buf: Buffer, offset: number): number => readSync(0, buf, offset, buf.length - offset, null)

/**
 * Manages private download headers. Values come from environment variables or stdin, never from the
 * command line, so they stay out of shell history and process listings.
 */
export const authProfilesCommand = (): Cmd => ({
  name: "auth-profiles",
  summary: "Manage private download headers",
  sub: [
    {
      name: "list",
      summary: "List auth profiles (header names only)",
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          const ps = yield* loadProfiles(e.root.dir)
          for (const w of ps.warnings) c.info`${w}`
          for (const bad of ps.problems()) c.info`${bad}`
          const out = ps.profiles.map((p) => {
            const pub = publicProfile(p)
            c.info`${pub.id}: ${pub.headerNames.join(", ")} -> ${printableASCII(pub.origins.join(", "))}`
            return pub
          })
          return { profiles: out }
        })
      )
    },
    {
      name: "add",
      summary: "Add or replace an auth profile",
      options: [
        { name: "id", value: "<id>", help: "Profile id" },
        {
          name: "origin",
          value: "<https://host>",
          repeatable: true,
          help: "An origin the headers may be sent to (repeatable)"
        },
        {
          name: "header-env",
          value: "<Name=ENV_VAR>",
          repeatable: true,
          help: "A header whose value is read from an environment variable"
        },
        { name: "header-stdin", value: "<Name>", help: "A header whose value is read from the first line of stdin" }
      ],
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          const id = yield* required(c, "id", "id")
          const headers: Record<string, string> = {}
          for (const spec of c.strings("header-env")) {
            const eq = spec.indexOf("=")
            const name = eq < 0 ? "" : spec.slice(0, eq)
            const env = eq < 0 ? "" : spec.slice(eq + 1)
            if (eq < 0 || name === "" || env === "") return yield* inputf("--header-env takes Name=ENV_VAR")
            const v = process.env[env] ?? ""
            if (v === "") return yield* inputf(`environment variable ${env} is empty or unset`)
            headers[name] = v
          }
          const stdinName = c.string("header-stdin")
          if (stdinName !== "") {
            const line = stdinLine()
            if (line === undefined || line === "") return yield* inputf("no header value on stdin")
            headers[stdinName] = line
          }
          const p: Profile = { id, origins: c.strings("origin"), headers }
          const saved = yield* Effect.result(saveProfile(e.root.dir, p))
          if (Result.isFailure(saved)) return yield* inputf(saved.failure.message)
          const pub = publicProfile(p)
          yield* e.audit.change("auth-profiles", "add", "auth-profile", pub.id)
          c.info`Saved auth profile ${pub.id} (${pub.headerNames.join(", ")}) for ${printableASCII(pub.origins.join(", "))}.`
          return { profile: pub }
        })
      )
    },
    {
      name: "remove",
      summary: "Remove an auth profile",
      usage: "<id>",
      minArgs: 1,
      maxArgs: 1,
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          const id = c.args[0] ?? ""
          const removed = yield* removeProfile(e.root.dir, id)
          if (removed) yield* e.audit.change("auth-profiles", "remove", "auth-profile", id)
          return { removed }
        })
      )
    }
  ]
})
