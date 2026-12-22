// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The `models import`, `backends` and `auth-profiles` commands. */
import { Effect, Result } from "effect"
import { readSync } from "node:fs"
import { marshalPlan, type Plan, type Progress } from "../acquire/plan.ts"
import { loadProfiles, type Profile, publicProfile, removeProfile, saveProfile } from "../acquire/profiles.ts"
import { resolve } from "../acquire/resolve.ts"
import {
  add as addBackend,
  decodeDefinition,
  marshalDefinition,
  marshalDefinitionIndent,
  remove as removeBackend
} from "../backends/definition.ts"
import type { Registry } from "../backends/definition.ts"
import { findingCodec } from "../backends/detect.ts"
import { hostCodec, installLabel, installOf, probeAccelerators } from "../backends/host.ts"
import { MODE_MANUAL, recommendationCodec, type Selection, selectionCodec } from "../backends/routing.ts"
import { type Ctx, inputf } from "../cli/cli.ts"
import { namedVariable } from "../conf/environment.ts"
import { Lines } from "../cli/printable.ts"
import { padRight } from "../cli/table.ts"
import { hfToken } from "../hub/settings.ts"
import { withOperation } from "../lease/lease.ts"
import {
  addExportedDefinition,
  changeBackend,
  deleteImport,
  describeBackends,
  ImportedModelError,
  importedModel,
  rateBackends
} from "../library/imports.ts"
import { ImportTimedOutError } from "../library/jobs.ts"
import { type Library, NotFoundError, open as openLibraryAt } from "../library/library.ts"
import { bytesText } from "../memory/gib.ts"
import type { Inspection } from "../models/inspect.ts"
import * as J from "../models/json.ts"
import { exportModel, HASH_AUTHORITATIVE, HASH_USER, known, modelCodec, TASKS, variantCodec } from "../models/model.ts"
import { rawJSON } from "../shared/json.ts"
import { quoted, printableASCII } from "../termsafe/termsafe.ts"
import { type Cmd, withEnv } from "./common.ts"
import { type Env, storeOf } from "./env.ts"
import { commandError } from "./errors.ts"
import { readInputFile, required } from "./options.ts"

/** The root's library: its models joined with this device's backends. */
export const openLibrary = (e: Env) =>
  Effect.flatMap(probeAccelerators({}), (acc) => openLibraryAt(e.root, storeOf(e), e.catalog, acc))

/** A command that runs with the root's library. */
export const withLibrary = <A, E, R>(run: (c: Ctx, e: Env, l: Library) => Effect.Effect<A, E, R>) =>
  withEnv((c, e) => Effect.flatMap(openLibrary(e), (l) => run(c, e, l)))

const strings = J.slice(J.string)
const raw = <A>(a: A, codec: J.Codec<A>) => rawJSON(J.marshal(a, codec))

/** Explains which backend runs a model, with every option. */
const printSelection = (c: Ctx, s: Selection, reg: Registry): void => {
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

const notInCatalog = (id: string) => inputf(`model ${quoted(id)} is not in the catalog or imported`)

/** The library's NotFoundError as bad input. */
const orNotFound = <A, E, R>(id: string, eff: Effect.Effect<A, E, R>) =>
  Effect.catchIf(
    eff,
    (err): err is E & NotFoundError => err instanceof NotFoundError,
    () => Effect.fail(notInCatalog(id))
  )

/** An operation's refusal as bad input. */
const asInput = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
  Effect.mapError(eff, (err) => (err instanceof ImportedModelError ? inputf(err.message) : err))

const resolvePlan = (c: Ctx, e: Env) =>
  Effect.gen(function* () {
    return yield* resolve(e.root.dir, {
      source: c.args[0] ?? "",
      files: c.strings("file"),
      revision: c.string("revision"),
      sha256: c.string("sha256"),
      authProfile: c.string("auth-profile"),
      allowPrivate: c.bool("allow-private") || (yield* storeOf(e).privateImportsAllowed()),
      allowLocal: true,
      onHost: true,
      confirmed: c.bool("yes"),
      allowHttp: c.bool("allow-http"),
      id: c.string("id"),
      name: c.string("name"),
      task: c.string("task"),
      hfToken: yield* hfToken(e.config.hfToken)
    })
  })

const printSource = (c: Ctx, plan: Plan): void => {
  c.info`Source: ${plan.display}`
  if (plan.revision !== "") c.info`Revision: ${plan.revision}`
  for (const w of plan.warnings) c.info`Warning: ${w.text}`
}

const printFiles = (c: Ctx, plan: Plan): void => {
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
}

const printPreview = (c: Ctx, backend: string, detected: string): void => {
  if (backend !== "" && backend !== "auto") c.info`Backend: ${backend} (your choice)`
  else if (detected !== "") {
    c.info`Backend: ${detected} (automatic, from the source's metadata; checked again after download)`
  } else {
    c.info`Backend: none detected yet. The import can finish without one; choose one later with local-base models backend.`
  }
}

const dryRunStatus = (c: Ctx, plan: Plan): string => {
  const status = plan.custom && !c.bool("yes") ? "confirm_source" : !plan.task ? "choose_task" : "planned"
  if (status === "confirm_source")
    c.info`Source not contacted. After reviewing the URL, use --yes --dry-run to request metadata.`
  if (!plan.task) c.info`Choose --task before importing.`
  return status
}

/** Phase and percentage on stderr, each line once. */
const progressPrinter = (c: Ctx) => {
  let last = ""
  return (p: Progress): void => {
    if (c.global.json) return
    if (p.note !== "") {
      c.error`${p.note}`
      return
    }
    const line = p.total > 0 ? `${p.phase} ${p.file} ${Math.floor((p.done * 100) / p.total)}%` : `${p.phase} ${p.file}`
    if (line !== last) {
      c.error`${line}`
      last = line
    }
  }
}

const runImport = (c: Ctx, e: Env, l: Library) =>
  Effect.gen(function* () {
    const backend = c.string("backend")
    if (backend !== "" && backend !== "auto" && l.registry.get(backend) === undefined) {
      return yield* inputf(`backend ${quoted(backend)} is not registered (see local-base backends list)`)
    }
    const task = c.string("task")
    if (task !== "" && !TASKS.includes(task)) return yield* inputf(`task must be one of ${TASKS.join(", ")}`)
    const plan = yield* resolvePlan(c, e)
    printSource(c, plan)
    if (plan.choices.length > 0) {
      if (!c.bool("dry-run")) {
        return yield* inputf(
          `the repository has several weight files; choose one with --file: ${plan.choices.join(", ")}`
        )
      }
      c.info`Choose one weight file with --file from ${plan.choices.join(", ")}`
      return { plan: rawJSON(marshalPlan(plan)), status: "choose_file", recommendation: null }
    }
    printFiles(c, plan)
    const preview = l.preview(plan)
    printPreview(c, backend, preview.backendId)
    const out = { plan: rawJSON(marshalPlan(plan)), recommendation: raw(preview, recommendationCodec) }
    if (c.bool("dry-run")) {
      const status = dryRunStatus(c, plan)
      return { ...out, status, unchecked: ["file_contents", "runtime", "memory_admission", "inference"] }
    }
    if (plan.custom && !c.bool("yes")) {
      return yield* inputf("this is a custom source; read the warning above and re-run with --yes to download it")
    }
    if (plan.task === "") {
      return yield* inputf(`the source does not say what the model does; choose --task (${TASKS.join(", ")})`)
    }
    const { result, selection } = yield* l.jobs
      .importNow(plan, backend, progressPrinter(c))
      .pipe(
        Effect.mapError((err) =>
          err instanceof ImportTimedOutError
            ? commandError(
                `${err.message} Run it again to resume it. To allow longer, run: local-base configure --import-deadline-hours <hours>`
              )
            : err
        )
      )
    if (backend !== "" && backend !== "auto") yield* e.audit.backendChanged("import", result.model.id, backend)
    yield* e.audit.change("imports", "import", "model", result.model.id)
    c.info`Imported ${result.model.id} into ${result.dir}.`
    c.info`Downloading a model does not prove it runs; the backend below starts it on first use.`
    printSelection(c, selection, l.registry)
    return { ...out, model: raw(result.model, modelCodec), selection: raw(selection, selectionCodec) }
  })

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
  run: withLibrary(runImport)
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
      const backendId = c.string("set")
      const changing = c.has("set") || c.bool("auto")
      const choice = c.has("set") ? { backendId, variantId: c.string("variant") } : undefined
      const s = yield* orNotFound(
        id,
        changing ? changeBackend(l, id, choice) : Effect.flatMap(l.get(id), (en) => l.selection(en))
      )
      if (changing) yield* e.audit.backendChanged(choice === undefined ? "reset" : "set", id, backendId)
      printSelection(c, s, l.registry)
      return { modelId: id, selection: raw(s, selectionCodec) }
    })
  )
})

/** Inspections by model id, keys sorted. */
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
      const { host, recommendation: rec, findings } = rateBackends(l, en, ins)
      c.info`Automatic choice: ${rec.backendId === "" ? "none" : rec.backendId + " (" + rec.variantId + ")"}`
      for (const v of en.model.variants) {
        c.info`Variant ${v.id}:`
        for (const f of findings.filter((f) => f.variantId === v.id)) {
          c.info`  ${padRight(f.backendId, 30)} ${padRight(f.rating, 12)} ${f.reasons.map((r) => r.code).join(",")}`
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

export const modelsAddDefinitionCommand = (): Cmd => ({
  name: "add-definition",
  summary: "Add a model definition exported by models export",
  usage: "<file.json>",
  minArgs: 1,
  maxArgs: 1,
  run: withLibrary((c, e, l) =>
    Effect.gen(function* () {
      const definition = yield* readInputFile(c.args[0] ?? "")
      const { model: m, selection } = yield* asInput(addExportedDefinition(l, definition))
      yield* e.audit.change("imports", "add-definition", "model", m.id)
      c.info`Added ${m.id}. Its files are not downloaded; backend selection on this device is automatic.`
      printSelection(c, selection, l.registry)
      return { model: raw(m, modelCodec), selection: raw(selection, selectionCodec) }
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
      const en = yield* asInput(importedModel(l, id))
      if (!c.bool("yes")) return yield* inputf(`this deletes ${en.dir}; re-run with --yes`)
      yield* deleteImport(l, en)
      yield* e.audit.change("imports", "delete", "model", id)
      c.info`Deleted ${id}.`
      return { deleted: id }
    })
  )
})

const backendList = (): Cmd => ({
  name: "list",
  summary: "List registered backends and their state on this device",
  run: withLibrary((c, _e, l) =>
    Effect.sync(() => {
      const described = describeBackends(l)
      for (const d of l.registry.all()) {
        c.info`${padRight(d.id, 30)} ${padRight(d.builtIn ? "built-in" : "custom", 10)} ${padRight(installLabel(l.host(), d.id), 40)} ${d.tasks.join(",")}`
      }
      for (const d of described.skipped ?? []) c.info`Skipped: ${d}`
      c.info`Accelerators on this device: ${l.host().accelerators.join(", ")}`
      return { ...described, host: raw(described.host, hostCodec) }
    })
  )
})

const backendShow = (): Cmd => ({
  name: "show",
  summary: "Show a backend definition",
  usage: "<backendId>",
  minArgs: 1,
  maxArgs: 1,
  run: withLibrary((c, _e, l) =>
    Effect.gen(function* () {
      const id = c.args[0] ?? ""
      const d = l.registry.get(id)
      if (d === undefined) return yield* inputf(`backend ${quoted(id)} is not registered`)
      if (!c.global.json) c.info`${new Lines(marshalDefinitionIndent(d))}`
      return { backend: rawJSON(marshalDefinition(d)), builtIn: d.builtIn, install: installOf(l.host(), d.id) }
    })
  )
})

const backendAdd = (): Cmd => ({
  name: "add",
  summary: "Register a custom backend from a definition file",
  options: [{ name: "file", value: "<definition.json>", help: "A localbase.backend/v1 definition" }],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const path = yield* required(c, "file", "file")
      const decoded = decodeDefinition(yield* readInputFile(path))
      if ("error" in decoded) return yield* inputf(`invalid backend definition: ${decoded.error}`)
      const d = decoded.definition
      const added = yield* Effect.result(withOperation(e.root.dir, "register backend", addBackend(e.root.dir, d)))
      if (Result.isFailure(added)) return yield* inputf(added.failure.message)
      yield* e.audit.backendRegistered(d.id)
      c.info`Registered backend ${d.id}. LocalBase starts ${d.launch?.command ?? ""} only when a model you chose it for runs.`
      return { backend: rawJSON(marshalDefinition(d)) }
    })
  )
})

const backendRemove = (): Cmd => ({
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
})

export const backendsCommand = (): Cmd => ({
  name: "backends",
  summary: "List and register model backends",
  sub: [backendList(), backendShow(), backendAdd(), backendRemove()]
})

/** The first line of stdin, up to 32 KiB, without its line ending; undefined when there is none. */
const stdinLine = (): string | undefined => {
  const buf = Buffer.alloc(32 << 10)
  let n = 0
  try {
    for (;;) {
      const got = readSync(0, buf, n, buf.length - n, null)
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
            const v = yield* namedVariable(env)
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
