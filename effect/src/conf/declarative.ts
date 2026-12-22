// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Declarative configuration (internal/conf/declarative.go, TS declarative.ts): the versioned TOML
 * document `config validate/plan/apply/show` read and write. It holds the listener, runtime, model and
 * memory settings; secrets, observability and process overrides are not part of it and are preserved
 * on apply.
 */
import { Result } from "effect"
import type { Catalog } from "../catalog/catalog.ts"
import { isDecision, isEmbedding } from "../catalog/spec.ts"
import { trimWhitespace } from "../obs/otlpconfig.ts"
import { cloneConfig, type Config, emptyConfig, KINDS, type MemoryReserve } from "../store/config.ts"
import { parseDocument as parseToml, TomlError, type TomlDocument, type TomlTable } from "../toml/Toml.ts"
import { compatible, DocumentError, ineligible, type Issue, kindField, summary } from "./conf.ts"
import { compareBytes } from "../shared/order.ts"

/** A document value: what JSON.stringify writes as the TS build does. */
export type DocValue = string | number | boolean | null | ReadonlyArray<DocValue> | DocObject
export interface DocObject {
  readonly [key: string]: DocValue
}

/**
 * Validates a TOML document as the TS zod schema does and returns its settings: a configuration with
 * only the declarative fields set, selections sorted.
 */
export const parseDocument = (text: string, cat: Catalog): Result.Result<Config, DocumentError> => {
  const doc = parseToml(text)
  // Parser diagnostics can contain source text, including pasted secrets.
  if (doc instanceof TomlError) return Result.fail(new DocumentError({ message: "Invalid TOML configuration." }))
  const v = new Validator(doc, cat)
  const c = v.document(doc.root)
  if (v.issues.length > 0) return Result.fail(new DocumentError({ message: summary(v.issues) }))
  normalize(c)
  return Result.succeed(c)
}

const normalize = (c: Config): void => {
  for (const k of KINDS) c.selected[k] = [...(c.selected[k] ?? [])].sort(compareBytes)
}

/** The declarative view of a configuration, in the TS schema's key order, selections sorted. */
export const document = (c: Config): DocObject => {
  const n = project(c)
  normalize(n)
  const ids = (k: string): Array<string> => n.selected[k] ?? []
  const active = (k: string): string => n.active[k] ?? ""
  const parallel = /^[+-]?\d+$/.test(n.parallel) ? Number(n.parallel) : n.parallel
  const reserve = (r: MemoryReserve): DocObject => ({ percent: r.percent, minimumGb: r.minimumGb })
  const models: Record<string, DocValue> = {
    allowExperimental: n.allowExperimental,
    selectedLlmModels: ids("llm"),
    selectedSttModels: ids("stt"),
    selectedTtsModels: ids("tts"),
    selectedImageModels: ids("image"),
    selectedVideoModels: ids("video"),
    activeLlmModel: active("llm"),
    activeSttModel: active("stt"),
    activeTtsModel: active("tts"),
    activeImageModel: active("image"),
    activeVideoModel: active("video")
  }
  // Go only (DESIGN §18): rendered only when set, so a TS-shaped document stays byte-identical.
  if (n.defaultLlms !== undefined && n.defaultLlms.length >= 2) models["defaultLlmModels"] = [...n.defaultLlms]
  return {
    version: 1,
    gateway: { host: n.gatewayHost, port: n.gatewayPort },
    runtime: {
      host: n.host,
      port: n.port,
      ctxSize: n.ctxSize,
      ctxMode: n.ctxMode,
      parallel,
      sttHost: n.sttHost,
      sttPort: n.sttPort
    },
    models,
    memory: { systemReserve: reserve(n.systemReserve), acceleratorReserve: reserve(n.acceleratorReserve) }
  }
}

/** Copies the declarative fields of c. */
export const project = (c: Config): Config => {
  const n: Config = {
    ...emptyConfig(),
    gatewayHost: c.gatewayHost,
    gatewayPort: c.gatewayPort,
    host: c.host,
    port: c.port,
    ctxSize: c.ctxSize,
    ctxMode: c.ctxMode,
    parallel: c.parallel,
    sttHost: c.sttHost,
    sttPort: c.sttPort,
    allowExperimental: c.allowExperimental,
    systemReserve: { ...c.systemReserve },
    acceleratorReserve: { ...c.acceleratorReserve },
    defaultLlms: c.defaultLlms === undefined ? undefined : [...c.defaultLlms]
  }
  for (const k of KINDS) {
    n.selected[k] = [...(c.selected[k] ?? [])]
    n.active[k] = c.active[k] ?? ""
  }
  return n
}

/** Applies a document's settings over current (TS composeConfiguration): everything else, secrets included, is kept. */
export const compose = (current: Config, desired: Config): Config => {
  const next = cloneConfig(current)
  const d = project(desired)
  next.gatewayHost = d.gatewayHost
  next.gatewayPort = d.gatewayPort
  next.host = d.host
  next.port = d.port
  next.ctxSize = d.ctxSize
  next.ctxMode = d.ctxMode
  next.parallel = d.parallel
  next.sttHost = d.sttHost
  next.sttPort = d.sttPort
  next.allowExperimental = d.allowExperimental
  next.selected = d.selected
  next.active = d.active
  next.defaultLlms = d.defaultLlms
  next.systemReserve = d.systemReserve
  next.acceleratorReserve = d.acceleratorReserve
  return next
}

/** One planned setting change. */
export interface Change {
  readonly path: string
  readonly before: DocValue
  readonly after: DocValue
  /** "hot" | "restart-required" */
  readonly activation: string
}

/** A document compared with the saved configuration (TS configurationPlanSchema), in Go's JSON key order. */
export interface Plan {
  readonly changed: boolean
  readonly restartRequired: boolean
  readonly pendingRestart: boolean
  readonly changes: ReadonlyArray<Change>
}

const isObject = (v: DocValue | undefined): v is DocObject => typeof v === "object" && v !== null && !Array.isArray(v)

const stringify = (v: DocValue | undefined): string => JSON.stringify(v ?? null)

/**
 * Diffs desired against current (undefined: nothing saved). The listener and memory policy need a
 * restart; the rest applies hot. A newly selected video model must be eligible on this host.
 */
export const planChanges = (
  current: Config | undefined,
  desired: Config,
  pending: boolean,
  cat: Catalog
): Result.Result<Plan, DocumentError> => {
  const previous = current?.selected["video"] ?? []
  for (const id of desired.selected["video"] ?? []) {
    if (previous.includes(id)) continue
    const s = cat.byId(id)
    if (s !== undefined) {
      const reason = ineligible(s, desired.allowExperimental)
      if (reason !== "") return Result.fail(new DocumentError({ message: `${id}: ${reason}` }))
    }
  }
  const before = current === undefined ? undefined : document(current)
  const after = document(desired)
  const changes: Array<Change> = []
  const compare = (path: string, left: DocValue | undefined, right: DocValue | undefined, activation: string) => {
    if (isObject(right)) {
      const l = isObject(left) ? left : undefined
      for (const k of Object.keys(right)) compare(`${path}.${k}`, l?.[k], right[k], activation)
      return
    }
    if (stringify(left) !== stringify(right)) {
      changes.push({ path, before: left ?? null, after: right ?? null, activation })
    }
  }
  const section = (name: string) => ({ l: before?.[name], r: after[name] })
  for (const [name, activation] of [
    ["gateway", "restart-required"],
    ["runtime", "hot"],
    ["models", "hot"],
    ["memory", "restart-required"]
  ] as const) {
    const { l, r } = section(name)
    compare(name, l, r, activation)
    if (name === "models" && isObject(l) && Object.hasOwn(l, "defaultLlmModels")) {
      if (!isObject(r) || !Object.hasOwn(r, "defaultLlmModels")) {
        changes.push({
          path: "models.defaultLlmModels",
          before: l["defaultLlmModels"] ?? null,
          after: null,
          activation
        })
      }
    }
  }
  changes.sort((a, b) => compareBytes(a.path, b.path))
  return Result.succeed({
    changed: changes.length > 0,
    restartRequired: pending || changes.some((c) => c.activation === "restart-required"),
    pendingRestart: pending,
    changes
  })
}

/**
 * Writes the document as TOML (TS renderConfiguration): scalars first in each table, then its
 * subtables, values JSON-encoded.
 */
export const render = (c: Config): string => {
  const lines = ["# Secrets and process overrides are omitted and preserved on apply.", "version = 1"]
  const table = (path: string, o: DocObject) => {
    lines.push("", `[${path}]`)
    for (const [k, v] of Object.entries(o)) if (!isObject(v)) lines.push(`${k} = ${stringify(v)}`)
    for (const [k, v] of Object.entries(o)) if (isObject(v)) table(`${path}.${k}`, v)
  }
  const doc = document(c)
  for (const name of ["gateway", "runtime", "models", "memory"]) {
    const v = doc[name]
    if (isObject(v)) table(name, v)
  }
  return lines.join("\n") + "\n"
}

// ---- validation (the TS zod schema, issue for issue)

type Table = TomlTable
type Path = ReadonlyArray<string>

const isTable = (x: unknown): x is Table => typeof x === "object" && x !== null && !Array.isArray(x)

const has = (t: Table, k: string): boolean => Object.hasOwn(t, k)

const received = (x: unknown, present: boolean): string => {
  if (x === undefined || x === null) return present ? "null" : "undefined"
  switch (typeof x) {
    case "string":
      return "string"
    case "boolean":
      return "boolean"
    case "bigint":
      return "number"
    case "number":
      return Number.isNaN(x) ? "NaN" : "number"
  }
  if (Array.isArray(x)) return "array"
  if (typeof x === "object") return "object"
  return "unknown"
}

/** A TOML integer (bigint) or float as a JavaScript number. */
const numberOf = (x: unknown): number | undefined =>
  typeof x === "bigint" ? Number(x) : typeof x === "number" ? x : undefined

const MODEL_KEYS: ReadonlyArray<string> = [
  "allowExperimental",
  "selectedLlmModels",
  "selectedSttModels",
  "selectedTtsModels",
  "selectedImageModels",
  "selectedVideoModels",
  "activeLlmModel",
  "activeSttModel",
  "activeTtsModel",
  "activeImageModel",
  "activeVideoModel",
  "defaultLlmModels"
]

const at = (path: Path, ...k: Array<string>): Array<string> => [...path, ...k]

class Validator {
  readonly issues: Array<Issue> = []
  /** Issues that stop a parent refinement (zod's invalid type and unrecognized-key issues). */
  private aborted = 0

  constructor(
    private readonly doc: TomlDocument,
    private readonly cat: Catalog
  ) {}

  private add(path: Path, message: string): void {
    const p = path.join(".")
    this.issues.push({ path: p === "" ? "input" : p, message })
  }

  private abort(path: Path, message: string): void {
    this.add(path, message)
    this.aborted++
  }

  /** A table's keys in JavaScript enumeration order: integer-like keys ascending, then the rest as written. */
  private keys(t: Table): Array<string> {
    const o: Record<string, null> = Object.create(null)
    for (const k of this.doc.keys(t)) o[k] = null
    return Object.keys(o)
  }

  /** A strict object: fn reads the known keys, then extra keys are reported. */
  private object(x: unknown, present: boolean, p: Path, known: ReadonlyArray<string>, fn: (o: Table, p: Path) => void) {
    if (!isTable(x)) {
      this.abort(p, `Invalid input: expected object, received ${received(x, present)}`)
      return
    }
    fn(x, p)
    const extra = this.keys(x)
      .filter((k) => !known.includes(k))
      .map((k) => `"${k}"`)
    if (extra.length === 1) this.abort(p, `Unrecognized key: ${extra[0]}`)
    else if (extra.length > 1) this.abort(p, `Unrecognized keys: ${extra.join(", ")}`)
  }

  private field(m: Table, path: Path, key: string, known: ReadonlyArray<string>, fn: (o: Table, p: Path) => void) {
    this.object(m[key], has(m, key), at(path, key), known, fn)
  }

  /** z.number() with .int() when integer, then min and max. */
  private num(o: Table, path: Path, key: string, integer: boolean, lo: number, hi: number): number {
    const p = at(path, key)
    const x = o[key]
    const f = numberOf(x)
    if (f === undefined || Number.isNaN(f)) {
      this.abort(p, `Invalid input: expected number, received ${received(x, has(o, key))}`)
      return 0
    }
    if (integer && (!Number.isFinite(f) || f !== Math.trunc(f) || Math.abs(f) > Number.MAX_SAFE_INTEGER)) {
      this.abort(p, "Invalid input: expected int, received number")
      return 0
    }
    if (!Number.isFinite(f)) {
      this.abort(p, "Invalid input: expected number, received number")
      return 0
    }
    if (f < lo) this.add(p, `Too small: expected number to be >=${lo}`)
    else if (hi !== Infinity && f > hi) this.add(p, `Too big: expected number to be <=${hi}`)
    return f
  }

  private str(x: unknown, present: boolean, p: Path): string | undefined {
    if (typeof x !== "string") {
      this.abort(p, `Invalid input: expected string, received ${received(x, present)}`)
      return undefined
    }
    return x
  }

  private host(o: Table, path: Path, key: string): string {
    const p = at(path, key)
    const s = this.str(o[key], has(o, key), p)
    if (s === undefined) return ""
    if (s.length < 1) this.add(p, "Too small: expected string to have >=1 characters")
    else if (s.length > 253) this.add(p, "Too big: expected string to have <=253 characters")
    if (s !== trimWhitespace(s) || /\s/.test(s)) this.add(p, "must not contain whitespace")
    return s
  }

  private port(o: Table, path: Path, key: string): number {
    return this.num(o, path, key, true, 1, 65535)
  }

  document(root: Table): Config {
    const c = emptyConfig()
    this.object(root, true, [], ["version", "gateway", "runtime", "models", "memory"], (o) => {
      const version = numberOf(o["version"])
      if (version !== 1) this.abort(["version"], "Invalid input: expected 1")
      this.field(o, [], "gateway", ["host", "port"], (g, p) => {
        c.gatewayHost = this.host(g, p, "host")
        c.gatewayPort = this.port(g, p, "port")
      })
      this.field(o, [], "runtime", ["host", "port", "ctxSize", "ctxMode", "parallel", "sttHost", "sttPort"], (r, p) => {
        c.host = this.host(r, p, "host")
        c.port = this.port(r, p, "port")
        c.ctxSize = this.num(r, p, "ctxSize", true, 2048, 2_147_483_647)
        const mode = r["ctxMode"]
        if (mode === "auto" || mode === "explicit") c.ctxMode = mode
        else this.abort(at(p, "ctxMode"), `Invalid option: expected one of "auto"|"explicit"`)
        const x = r["parallel"]
        if (typeof x === "string") {
          if (x === "auto") c.parallel = x
        } else {
          const f = numberOf(x)
          if (f !== undefined && f >= 1 && f <= 4 && f === Math.trunc(f)) c.parallel = String(f)
        }
        if (c.parallel === "") this.abort(at(p, "parallel"), "Invalid input")
        c.sttHost = this.host(r, p, "sttHost")
        c.sttPort = this.port(r, p, "sttPort")
      })
      this.field(o, [], "models", MODEL_KEYS, (m, p) => this.models(m, p, c))
      this.field(o, [], "memory", ["systemReserve", "acceleratorReserve"], (m, p) => {
        const reserve = (key: string, dst: MemoryReserve) =>
          this.field(m, p, key, ["percent", "minimumGb"], (r, rp) => {
            dst.percent = this.num(r, rp, "percent", false, 0, 100)
            dst.minimumGb = this.num(r, rp, "minimumGb", false, 0, Infinity)
          })
        reserve("systemReserve", c.systemReserve)
        reserve("acceleratorReserve", c.acceleratorReserve)
      })
    })
    return c
  }

  /**
   * createModelConfigurationSchema with eligibility checked for every kind but video (TS
   * parseConfiguration); the selection refinement runs only when the object itself parsed.
   */
  private models(m: Table, p: Path, c: Config): void {
    const start = this.aborted
    if (has(m, "allowExperimental")) {
      const x = m["allowExperimental"]
      if (typeof x === "boolean") c.allowExperimental = x
      else this.abort(at(p, "allowExperimental"), `Invalid input: expected boolean, received ${received(x, true)}`)
    }
    for (const k of KINDS) {
      const field = `selected${kindField(k)}Models`
      const x = m[field]
      if (!Array.isArray(x)) {
        this.abort(at(p, field), `Invalid input: expected array, received ${received(x, has(m, field))}`)
        continue
      }
      const ids: Array<string> = []
      x.forEach((e: unknown, i) => {
        const ep = at(p, field, String(i))
        const s = this.str(e, true, ep)
        if (s === undefined) return
        if (s === "") this.add(ep, "Too small: expected string to have >=1 characters")
        ids.push(s)
      })
      c.selected[k] = ids
    }
    for (const k of KINDS) {
      const field = `active${kindField(k)}Model`
      const s = this.str(m[field], has(m, field), at(p, field))
      if (s === undefined) continue
      if (k === "llm" && s === "") this.add(at(p, field), "Too small: expected string to have >=1 characters")
      c.active[k] = s
    }
    let defaults: Array<string> | undefined
    if (has(m, "defaultLlmModels")) {
      const x = m["defaultLlmModels"]
      defaults = []
      if (!Array.isArray(x) || x.length === 0) {
        this.abort(
          at(p, "defaultLlmModels"),
          `Invalid input: expected a non-empty array, received ${received(x, true)}`
        )
      }
      if (Array.isArray(x)) {
        x.forEach((e: unknown, i) => {
          const s = this.str(e, true, at(p, "defaultLlmModels", String(i)))
          if (s !== undefined) defaults?.push(s)
        })
      }
    }
    // Unrecognized keys are reported by the caller after this returns, and they also stop the
    // refinement: check for them here.
    if (this.keys(m).some((k) => !MODEL_KEYS.includes(k))) return
    if (this.aborted > start) return
    const allow = c.allowExperimental
    for (const k of KINDS) {
      const field = `selected${kindField(k)}Models`
      const eligibility = k !== "video"
      const ids = c.selected[k] ?? []
      ids.forEach((id, i) => this.modelId(at(p, field, String(i)), id, k, allow, eligibility))
      if (new Set(ids).size !== ids.length) this.add(at(p, field), "must not contain duplicates")
      if (k === "llm" && ids.length === 0) this.add(at(p, field), "Too small: expected array to have >=1 items")
      if (eligibility) {
        ids.forEach((id, i) => {
          const s = this.cat.byId(id)
          if (s === undefined) return
          const reason = ineligible(s, allow)
          if (reason !== "") this.add(at(p, field, String(i)), reason)
        })
      }
    }
    for (const k of KINDS) {
      const id = c.active[k] ?? ""
      if (id !== "") this.modelId(at(p, `active${kindField(k)}Model`), id, k, allow, k !== "video")
    }
    for (const k of KINDS) {
      const id = c.active[k] ?? ""
      if (id !== "" && !(c.selected[k] ?? []).includes(id)) {
        this.add(at(p, `active${kindField(k)}Model`), "must also be present in its selected model list")
      }
    }
    this.defaultLlms(at(p, "defaultLlmModels"), defaults, c)
  }

  /**
   * The ordered default chat model list (Go only, DESIGN §18): selected chat models, no duplicates.
   * One entry is the active LLM itself, so it is stored as no list.
   */
  private defaultLlms(p: Path, ids: ReadonlyArray<string> | undefined, c: Config): void {
    if (ids === undefined) return
    const seen = new Set<string>()
    ids.forEach((id, i) => {
      const ip = at(p, String(i))
      const s = this.cat.byId(id)
      if (!(c.selected["llm"] ?? []).includes(id)) this.add(ip, "must also be present in selectedLlmModels")
      else if (s !== undefined && (isDecision(s) || isEmbedding(s))) this.add(ip, "must name a chat model")
      if (seen.has(id)) this.add(p, "must not contain duplicates")
      seen.add(id)
    })
    if (ids.length === 1) {
      if (ids[0] !== c.active["llm"]) this.add(p, "a single default must equal activeLlmModel")
      return
    }
    c.defaultLlms = [...ids]
  }

  /** TS modelIdSchema: non-empty, a catalog model of the kind, not catalog-only, and eligible. */
  private modelId(p: Path, id: string, kind: string, allow: boolean, eligibility: boolean): void {
    if (id === "") this.add(p, "Too small: expected string to have >=1 characters")
    const s = this.cat.byId(id)
    if (!compatible(s, kind)) this.add(p, `must name a catalog ${kind} model with compatible modalities`)
    if (s?.videoCatalogOnly === true) {
      this.add(p, "catalog-only models cannot be selected or active because LocalBase inference is unavailable")
    }
    if (eligibility && s !== undefined && ineligible(s, allow) !== "") {
      this.add(p, "model is experimental or unsupported on this platform")
    }
  }
}
