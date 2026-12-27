// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Declarative configuration: the versioned TOML
 * document `config validate/plan/apply/show` read and write. It holds the listener, runtime, model and
 * memory settings; secrets, observability and process overrides are not part of it and are preserved
 * on apply.
 */
import { Result, Schema, type SchemaAST, SchemaIssue } from "effect"
import type { Catalog } from "../catalog/catalog.ts"
import { isDecision, isEmbedding } from "../catalog/spec.ts"
import { trimWhitespace } from "../obs/otlpconfig.ts"
import { cloneConfig, type Config, emptyConfig, KINDS, type MemoryReserve } from "../store/config.ts"
import { parseToml } from "./toml.ts"
import { compatible, DocumentError, ineligible, type Issue, kindField, summary } from "./conf.ts"
import { MAX_CONTEXT_TOKENS, MIN_CONTEXT_TOKENS } from "./environment.ts"
import { typeName } from "../shared/guards.ts"
import { compareBytes } from "../shared/order.ts"

/** A value of the printed document. */
export type DocValue = string | number | boolean | null | ReadonlyArray<DocValue> | DocObject
export interface DocObject {
  readonly [key: string]: DocValue
}

/**
 * Validates a TOML document and returns its settings: a configuration with only the declarative fields set,
 * selections sorted.
 */
export const parseDocument = (text: string, cat: Catalog): Result.Result<Config, DocumentError> => {
  const doc = parseToml(text)
  // Parser diagnostics can name text from the file, including pasted secrets.
  if (Result.isFailure(doc)) return Result.fail(new DocumentError({ message: "Invalid TOML configuration." }))
  const read = Schema.decodeUnknownResult(documentSchema(cat), {
    errors: "all",
    onExcessProperty: "error",
    reportInput: true
  })(doc.success)
  if (Result.isFailure(read)) {
    return Result.fail(new DocumentError({ message: summary(issuesOf(read.failure.issue, [])) }))
  }
  const c = configOf(read.success)
  normalize(c)
  return Result.succeed(c)
}

const normalize = (c: Config): void => {
  for (const k of KINDS) c.selected[k] = [...(c.selected[k] ?? [])].sort(compareBytes)
}

/** The declarative view of a configuration, selections sorted. */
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
  // Rendered only when there are at least two.
  if (n.defaultLlms !== undefined && n.defaultLlms.length >= 2) models["defaultLlmModels"] = [...n.defaultLlms]
  return {
    version: 1,
    gateway: { host: n.gatewayHost, port: n.gatewayPort },
    runtime: {
      llmHost: n.llmHost,
      llmPort: n.llmPort,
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
    llmHost: c.llmHost,
    llmPort: c.llmPort,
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

/** Applies a document's settings over current: everything else, secrets included, is kept. */
export const compose = (current: Config, desired: Config): Config => {
  const next = cloneConfig(current)
  const d = project(desired)
  next.gatewayHost = d.gatewayHost
  next.gatewayPort = d.gatewayPort
  next.llmHost = d.llmHost
  next.llmPort = d.llmPort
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

/** A document compared with the saved configuration. */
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
 * Writes the document as TOML: scalars first in each table, then its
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

// ---- validation

const TYPE_NAMES: Partial<Record<SchemaAST.AST["_tag"], string>> = {
  Objects: "object",
  Arrays: "array",
  String: "string",
  Number: "number",
  Boolean: "boolean"
}

const formatLeaf = SchemaIssue.makeFormatterStandardSchemaV1()

const wrongType = (ast: SchemaAST.AST | undefined, received: string): string => {
  const { message, expected } = ast?.annotations ?? {}
  if (typeof message === "string") return message
  const wanted = typeof expected === "string" ? expected : ((ast && TYPE_NAMES[ast._tag]) ?? "another value")
  return `Invalid input: expected ${wanted}, received ${received}`
}

/** The schema's issues in document order; an object's unknown keys share one issue after its fields. */
const issuesOf = (issue: SchemaIssue.Issue, path: ReadonlyArray<PropertyKey>): Array<Issue> => {
  const say = (message: string): Array<Issue> => [{ path: path.map(String).join(".") || "input", message }]
  switch (issue._tag) {
    case "Pointer":
      return issuesOf(issue.issue, [...path, ...issue.path])
    case "Filter":
    case "Encoding":
      return issuesOf(issue.issue, path)
    case "InvalidType":
    case "AnyOf":
      return say(wrongType(issue.ast, typeName(issue.input)))
    case "Composite": {
      const fields = issue.ast._tag === "Objects" ? issue.ast.propertySignatures : []
      const unknown: Array<string> = []
      const known = issue.issues.flatMap((inner) => {
        if (inner._tag !== "Pointer") return issuesOf(inner, path)
        const key = inner.path[0]
        if (inner.issue._tag === "UnexpectedKey") {
          unknown.push(`"${String(key)}"`)
          return []
        }
        if (inner.issue._tag !== "MissingKey") return issuesOf(inner, path)
        const message = wrongType(fields.find((f) => f.name === key)?.type, "undefined")
        return [{ path: [...path, ...inner.path].map(String).join("."), message }]
      })
      if (unknown.length === 0) return known
      return [...known, ...say(`Unrecognized key${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`)]
    }
    default:
      return formatLeaf(issue).issues.flatMap(({ message }) => say(message))
  }
}

type Selection = { readonly path: ReadonlyArray<string | number>; readonly issue: string }

const NO_ITEMS = "Too small: expected array to have >=1 items"
const NO_CHARACTERS = "Too small: expected string to have >=1 characters"

const rule = <A>(holds: (value: A) => boolean, message: string, stop = false) =>
  Schema.makeFilter<A>((value) => holds(value) || message, undefined, stop)

const host = Schema.String.check(
  rule((s) => s !== "", NO_CHARACTERS),
  rule((s) => s.length <= 253, "Too big: expected string to have <=253 characters"),
  rule((s) => !/\s/.test(s) && s === trimWhitespace(s), "must not contain whitespace")
)

const number = Schema.Number.check(
  rule((n) => !Number.isNaN(n), "Invalid input: expected number, received NaN", true),
  rule(Number.isFinite, "Invalid input: expected number, received number", true)
)
const integer = Schema.Number.check(
  rule((n) => !Number.isNaN(n), "Invalid input: expected number, received NaN", true),
  rule(Number.isSafeInteger, "Invalid input: expected int, received number", true)
)
const atLeast = (low: number) => rule<number>((n) => n >= low, `Too small: expected number to be >=${low}`)
const atMost = (high: number) => rule<number>((n) => n <= high, `Too big: expected number to be <=${high}`)

const port = integer.check(atLeast(1), atMost(65535))
const reserve = Schema.Struct({
  percent: number.check(atLeast(0), atMost(100)),
  minimumGb: number.check(atLeast(0))
})
const ids = Schema.mutable(Schema.Array(Schema.String))

const ModelsSchema = Schema.Struct({
  allowExperimental: Schema.optionalKey(Schema.Boolean),
  selectedLlmModels: ids,
  selectedSttModels: ids,
  selectedTtsModels: ids,
  selectedImageModels: ids,
  selectedVideoModels: ids,
  activeLlmModel: Schema.String,
  activeSttModel: Schema.String,
  activeTtsModel: Schema.String,
  activeImageModel: Schema.String,
  activeVideoModel: Schema.String,
  defaultLlmModels: Schema.optionalKey(
    ids
      .annotate({ expected: "a non-empty array" })
      .check(rule((list) => list.length > 0, "Invalid input: expected a non-empty array, received array"))
  )
})
type Models = typeof ModelsSchema.Type

const byKind = (m: Models): Pick<Config, "selected" | "active"> => ({
  selected: {
    llm: m.selectedLlmModels,
    stt: m.selectedSttModels,
    tts: m.selectedTtsModels,
    image: m.selectedImageModels,
    video: m.selectedVideoModels
  },
  active: {
    llm: m.activeLlmModel,
    stt: m.activeSttModel,
    tts: m.activeTtsModel,
    image: m.activeImageModel,
    video: m.activeVideoModel
  }
})

/** The selection rules that need the catalog. A video model's eligibility is left to the plan. */
const selectionIssues = (m: Models, cat: Catalog): ReadonlyArray<Selection> => {
  const issues: Array<Selection> = []
  const add = (path: Selection["path"], issue: string) => issues.push({ path, issue })
  const allow = m.allowExperimental ?? false
  const { selected, active } = byKind(m)
  const refusal = (id: string, kind: string): string => {
    const s = cat.byId(id)
    return kind === "video" || s === undefined ? "" : ineligible(s, allow)
  }
  const checkId = (path: Selection["path"], id: string, kind: string) => {
    const s = cat.byId(id)
    if (!compatible(s, kind)) add(path, `must name a catalog ${kind} model with compatible modalities`)
    if (s?.videoCatalogOnly === true) {
      add(path, "catalog-only models cannot be selected or active because LocalBase inference is unavailable")
    }
    if (refusal(id, kind) !== "") add(path, "model is experimental or unsupported on this platform")
  }
  if (m.activeLlmModel === "") add(["activeLlmModel"], NO_CHARACTERS)
  for (const kind of KINDS) {
    const field = `selected${kindField(kind)}Models`
    const list = selected[kind] ?? []
    list.forEach((id, i) => {
      if (id === "") add([field, i], NO_CHARACTERS)
      checkId([field, i], id, kind)
    })
    if (new Set(list).size !== list.length) add([field], "must not contain duplicates")
    if (kind === "llm" && list.length === 0) add([field], NO_ITEMS)
    list.forEach((id, i) => {
      const reason = refusal(id, kind)
      if (reason !== "") add([field, i], reason)
    })
  }
  const chosen = KINDS.map((kind) => ({
    kind,
    path: [`active${kindField(kind)}Model`],
    id: active[kind] ?? ""
  })).filter(({ id }) => id !== "")
  for (const { kind, path, id } of chosen) checkId(path, id, kind)
  for (const { kind, path, id } of chosen) {
    if (!(selected[kind] ?? []).includes(id)) add(path, "must also be present in its selected model list")
  }
  const defaults = m.defaultLlmModels ?? []
  defaults.forEach((id, i) => {
    const s = cat.byId(id)
    const path = ["defaultLlmModels", i]
    if (!m.selectedLlmModels.includes(id)) add(path, "must also be present in selectedLlmModels")
    else if (s !== undefined && (isDecision(s) || isEmbedding(s))) add(path, "must name a chat model")
    if (defaults.indexOf(id) !== i) add(["defaultLlmModels"], "must not contain duplicates")
  })
  if (defaults.length === 1 && defaults[0] !== m.activeLlmModel) {
    add(["defaultLlmModels"], "a single default must equal activeLlmModel")
  }
  return issues
}

const documentSchema = (cat: Catalog) =>
  Schema.Struct({
    version: Schema.Literal(1).annotate({ message: "Invalid input: expected 1" }),
    gateway: Schema.Struct({ host, port }),
    runtime: Schema.Struct({
      llmHost: host,
      llmPort: port,
      ctxSize: integer.check(atLeast(MIN_CONTEXT_TOKENS), atMost(MAX_CONTEXT_TOKENS)),
      ctxMode: Schema.Literals(["auto", "explicit"]).annotate({
        message: 'Invalid option: expected one of "auto"|"explicit"'
      }),
      parallel: Schema.Literals(["auto", 1, 2, 3, 4]).annotate({ message: "Invalid input" }),
      sttHost: host,
      sttPort: port
    }),
    models: ModelsSchema.check(Schema.makeFilter((m) => selectionIssues(m, cat))),
    memory: Schema.Struct({ systemReserve: reserve, acceleratorReserve: reserve })
  })

const configOf = ({ gateway, runtime, models, memory }: ReturnType<typeof documentSchema>["Type"]): Config => {
  const defaults = models.defaultLlmModels
  return {
    ...emptyConfig(),
    ...runtime,
    gatewayHost: gateway.host,
    gatewayPort: gateway.port,
    parallel: String(runtime.parallel),
    allowExperimental: models.allowExperimental ?? false,
    ...byKind(models),
    // One default is the active model itself, so there is no list to keep.
    defaultLlms: defaults === undefined || defaults.length === 1 ? undefined : defaults,
    systemReserve: { ...memory.systemReserve },
    acceleratorReserve: { ...memory.acceleratorReserve }
  }
}
