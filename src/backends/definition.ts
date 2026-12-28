// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The backend registry: versioned definitions of the engines LocalBase can run models with, built in
 * or registered by a person under <root>/backends.d. Detection informs; it never hides a backend or
 * overrides a person's choice. A definition with an unknown field is refused.
 */
import { Data, Effect, Result, Schema } from "effect"
import * as fs from "node:fs"
import { basename, isAbsolute, join } from "node:path"
import { pathError } from "../gguf/gguf.ts"
import { TASKS } from "../models/model.ts"
import { trimWhitespace } from "../obs/otlpconfig.ts"
import * as safefile from "../safefile/safefile.ts"
import { marshalIndent } from "../shared/json.ts"
import { flag, jsonReader, maybe, orEmpty, sparse, sparseText, sparseTexts, text, texts } from "../shared/schema.ts"
import { quoted } from "../termsafe/termsafe.ts"
import crispasrCpu from "../../assets/backends/builtin/crispasr-cpu.json" with { type: "text" }
import crispasrMetal from "../../assets/backends/builtin/crispasr-metal.json" with { type: "text" }
import crispasrVulkan from "../../assets/backends/builtin/crispasr-vulkan.json" with { type: "text" }
import llamaCpu from "../../assets/backends/builtin/llama.cpp-cpu.json" with { type: "text" }
import llamaCuda from "../../assets/backends/builtin/llama.cpp-cuda.json" with { type: "text" }
import llamaMetal from "../../assets/backends/builtin/llama.cpp-metal.json" with { type: "text" }
import llamaVulkan from "../../assets/backends/builtin/llama.cpp-vulkan.json" with { type: "text" }
import sdMetal from "../../assets/backends/builtin/stable-diffusion.cpp-metal.json" with { type: "text" }
import sdVulkan from "../../assets/backends/builtin/stable-diffusion.cpp-vulkan.json" with { type: "text" }
import ttsServer from "../../assets/backends/builtin/tts-server.json" with { type: "text" }
import whisperCpu from "../../assets/backends/builtin/whisper.cpp-cpu.json" with { type: "text" }
import whisperMetal from "../../assets/backends/builtin/whisper.cpp-metal.json" with { type: "text" }
import whisperVulkan from "../../assets/backends/builtin/whisper.cpp-vulkan.json" with { type: "text" }
import llamaArchitectures from "../../assets/backends/llama.cpp-architectures.json" with { type: "text" }
import routingText from "../../assets/backends/routing.json" with { type: "text" }

/** The definition format version this build reads. */
export const SCHEMA = "localbase.backend/v1"

/**
 * Adapter interfaces this build implements. A definition names one; custom definitions may use any
 * of them with their own executable.
 */
export const ADAPTERS: ReadonlyArray<string> = [
  "llama-server/v1",
  "sd-server/v1",
  "whisper-server/v1",
  "tts-server/v1",
  "crispasr/v1",
  "process-openai/v1"
]

// ---- records ------------------------------------------------------------------------------------

const PlatformSchema = Schema.Struct({
  os: text,
  arch: text,
  /** metal | cuda | vulkan | cpu | ... */
  accelerator: text
})
/** One os/arch/accelerator a backend build runs on. */
export type Platform = typeof PlatformSchema.Type

const ArchitecturesSchema = Schema.Struct({
  /** loaded and qualified with this backend */
  supported: sparseTexts,
  /** documented to work, not qualified here */
  likely: sparseTexts,
  /** known not to work */
  unsupported: sparseTexts
})
/** How a backend rates model architectures. */
export type Architectures = typeof ArchitecturesSchema.Type

const RuntimeSchema = Schema.Struct({
  /** managed runtime package */
  family: text,
  /** file inside it */
  executable: text,
  /** a pinned package exists for this platform */
  managed: flag,
  /** the first release of the package that can run this backend; empty for any */
  since: sparseText
})
/** Where a built-in backend's executable comes from. */
export type Runtime = typeof RuntimeSchema.Type

const MemorySchema = Schema.Struct({
  weightsFactor: orEmpty(Schema.Finite, 0),
  overheadGb: orEmpty(Schema.Finite, 0),
  assumption: text
})
/**
 * A declared admission estimate for a custom backend: demand = weights × weightsFactor + overheadGb.
 * assumption says, in words, what the numbers cover; it is shown with every estimate.
 */
export type Memory = typeof MemorySchema.Type

const LaunchSchema = Schema.Struct({
  /** absolute path to an existing executable */
  command: text,
  /** templates: {model} {model_dir} {projector} {host} {port} {ctx} */
  args: texts,
  healthPath: sparseText,
  memory: maybe(MemorySchema)
})
/** How a custom backend starts (process-openai/v1, or a built-in adapter with its own executable). */
export type Launch = typeof LaunchSchema.Type

const DefinitionSchema = Schema.Struct({
  schema: text,
  id: text,
  name: text,
  engine: text,
  version: sparseText,
  adapter: text,
  tasks: texts,
  capabilities: texts,
  formats: texts,
  architectures: orEmpty(ArchitecturesSchema, {}),
  /** empty: no restriction declared */
  precisions: sparseTexts,
  /** task or capability -> required artifact roles */
  companions: sparse(Schema.Record(Schema.String, Schema.Array(Schema.String)), {}),
  platforms: orEmpty(Schema.Array(PlatformSchema), []),
  runtime: maybe(RuntimeSchema),
  launch: maybe(LaunchSchema),
  /** false keeps a backend out of automatic selection; it stays selectable. undefined means automatic. */
  automatic: maybe(Schema.Boolean),
  notes: sparseText
})

/** A backend. builtIn is not part of its JSON. */
export type Definition = typeof DefinitionSchema.Type & { readonly builtIn: boolean }

const emptyDefinition = Schema.decodeSync(DefinitionSchema)({})
const emptyLaunch = Schema.decodeSync(LaunchSchema)({})

/** A definition with empty values for every field not given. */
export const definition = (d: Partial<Definition> = {}): Definition => ({
  ...emptyDefinition,
  builtIn: false,
  ...d
})

/** A launch with empty values for every field not given. */
export const launch = (l: Partial<Launch> = {}): Launch => ({ ...emptyLaunch, ...l })

/** A definition as a JSON value, its empty optional fields left out. */
export const definitionValue = Schema.encodeSync(DefinitionSchema)

/** A definition as its file holds it. */
export const marshalDefinition = (d: Definition): string => marshalIndent(definitionValue(d))

const readDefinition = jsonReader(DefinitionSchema, { unknownKeys: "refuse" })

/** Decodes one definition, or says what is wrong (unknown fields, wrong types, syntax). */
export const decodeDefinition = (
  b: string | Uint8Array,
  builtIn = false
): { readonly definition: Definition } | { readonly error: string } =>
  Result.match(readDefinition(b), {
    onSuccess: (d) => ({ definition: { ...d, builtIn } }),
    onFailure: (e) => ({ error: e.message })
  })

// ---- validation ---------------------------------------------------------------------------------

const DEF_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/

const byteLength = (s: string): number => Buffer.byteLength(s, "utf8")

/** Checks a definition: what is wrong, or undefined when it is valid. */
export const validate = (d: Definition): string | undefined => {
  if (d.schema !== SCHEMA) return `schema must be ${quoted(SCHEMA)}`
  if (!DEF_ID_RE.test(d.id)) return `id ${quoted(d.id)} must be lowercase letters, digits, '.', '_' or '-'`
  if (trimWhitespace(d.name) === "" || byteLength(d.name) > 80) return "name is required (at most 80 characters)"
  if (!DEF_ID_RE.test(d.engine)) return "engine must be a lowercase identifier"
  if (!ADAPTERS.includes(d.adapter)) {
    return `adapter ${quoted(d.adapter)} is not an interface this LocalBase implements (${ADAPTERS.join(", ")})`
  }
  if (d.tasks.length === 0) return "tasks must list at least one task"
  if (d.formats.length === 0) return "formats must list at least one format"
  if (d.platforms.length === 0) return "platforms must list at least one platform"
  for (const t of d.tasks) if (!TASKS.includes(t)) return `unknown task ${quoted(t)}`
  for (const p of d.platforms) {
    if (p.os === "" || p.arch === "" || p.accelerator === "") return "each platform needs os, arch and accelerator"
  }
  if (!d.builtIn) {
    const l = d.launch
    if (l === undefined || l.command === "") {
      return "a custom backend needs launch.command, the absolute path of its executable"
    }
    if (!isAbsolute(l.command)) return "launch.command must be an absolute path"
    if (d.adapter === "process-openai/v1") {
      const m = l.memory
      if (m === undefined || m.weightsFactor < 1 || m.overheadGb < 0 || trimWhitespace(m.assumption) === "") {
        return "launch.memory needs weightsFactor >= 1, overheadGb >= 0 and an assumption saying what they cover"
      }
      if (!l.args.some((a) => a.includes("{port}"))) {
        return "launch.args must pass {port} so LocalBase can reach the server"
      }
    }
  }
  return undefined
}

/**
 * Whether routing may pick this backend. Only a built-in can be picked without being chosen: a
 * custom backend runs a program someone named, so it runs only for a model someone set it on,
 * whatever its definition or the routing rules say.
 */
export const automatic = (d: Definition): boolean => d.builtIn && (d.automatic === undefined || d.automatic)

export const supports = (d: Definition, taskOrCapability: string): boolean =>
  d.tasks.includes(taskOrCapability) || d.capabilities.includes(taskOrCapability)

// ---- errors -------------------------------------------------------------------------------------

/** A definition that cannot be read, registered or removed. */
export class BackendError extends Data.TaggedError("BackendError")<{ readonly message: string }> {}

const fail = (message: string) => new BackendError({ message })

// ---- the built-ins ------------------------------------------------------------------------------

/** A file imported `with { type: "text" }`: the compiler types a .json import as data, Bun gives its text. */
const asText = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v))

/** The built-in definitions, by file name. */
const BUILTIN_FILES: ReadonlyArray<readonly [string, unknown]> = [
  ["crispasr-cpu.json", crispasrCpu],
  ["crispasr-metal.json", crispasrMetal],
  ["crispasr-vulkan.json", crispasrVulkan],
  ["llama.cpp-cpu.json", llamaCpu],
  ["llama.cpp-cuda.json", llamaCuda],
  ["llama.cpp-metal.json", llamaMetal],
  ["llama.cpp-vulkan.json", llamaVulkan],
  ["stable-diffusion.cpp-metal.json", sdMetal],
  ["stable-diffusion.cpp-vulkan.json", sdVulkan],
  ["tts-server.json", ttsServer],
  ["whisper.cpp-cpu.json", whisperCpu],
  ["whisper.cpp-metal.json", whisperMetal],
  ["whisper.cpp-vulkan.json", whisperVulkan]
]

/** The names of the built-in definition files this build embeds. */
export const BUILTIN_FILE_NAMES: ReadonlyArray<string> = BUILTIN_FILES.map(([name]) => name)

const RoutingSchema = Schema.Struct({
  schema: Schema.Literal("localbase.routing/v1"),
  rules: Schema.Array(
    /** On os/arch, the order automatic selection tries backends. */
    Schema.Struct({ os: Schema.String, arch: Schema.String, prefer: Schema.Array(Schema.String) })
  )
})
/** The versioned rule table (routing.json). */
export type Routing = typeof RoutingSchema.Type

const readLlamaArchitectures = jsonReader(
  Schema.Struct({ tag: Schema.String, architectures: Schema.Array(Schema.String) }),
  { unknownKeys: "refuse" }
)

const readRouting = jsonReader(RoutingSchema, { unknownKeys: "refuse" })

interface Builtins {
  readonly defs: ReadonlyMap<string, Definition>
  readonly routing: Routing
}

let builtins: Builtins | undefined

/**
 * The embedded definitions and routing table, decoded and validated once. They ship with the build,
 * so one that does not load is a bug.
 */
export const builtinsFor = (platform: string): Builtins => {
  const llama = Result.getOrThrowWith(
    readLlamaArchitectures(asText(llamaArchitectures)),
    (e) => new Error(`llama.cpp architectures: ${e.message}`)
  )
  const defs = new Map<string, Definition>()
  for (const [name, raw] of BUILTIN_FILES) {
    const r = decodeDefinition(asText(raw), true)
    if ("error" in r) throw new Error(`built-in backend ${name}: ${r.error}`)
    const problem = validate(r.definition)
    if (problem !== undefined) throw new Error(`built-in backend ${name}: ${problem}`)
    const def = r.definition
    if (def.engine === "llama.cpp" && def.adapter === "llama-server/v1") {
      const { supported, unsupported } = def.architectures
      const likely = llama.architectures.filter((a) => !supported.includes(a) && !unsupported.includes(a))
      defs.set(def.id, { ...def, architectures: { supported, likely, unsupported } })
    } else defs.set(def.id, def)
  }
  if (platform === "win32") {
    for (const [source, id, accelerator, executable] of [
      ["llama.cpp-cpu", "llama.cpp-cpu", "cpu", "llama-server"],
      ["llama.cpp-cuda", "llama.cpp-cuda", "cuda", "llama-server-cuda"],
      ["crispasr-cpu", "crispasr-cpu", "cpu", "crispasr"],
      ["whisper.cpp-vulkan", "whisper.cpp-cpu", "cpu", "whisper-server"],
      ["stable-diffusion.cpp-vulkan", "stable-diffusion.cpp-cpu", "cpu", "sd-server"],
      ["stable-diffusion.cpp-vulkan", "stable-diffusion.cpp-cuda", "cuda", "sd-server-cuda"]
    ] as const) {
      const base = defs.get(source)!
      // Linux Vulkan qualification does not transfer to Windows CPU or CUDA.
      const arches = base.architectures
      const architectures: Architectures =
        id === "crispasr-cpu"
          ? { supported: ["kokoro"], likely: [], unsupported: ["qwen3-tts"] }
          : base.engine === "stable-diffusion.cpp"
            ? {
                supported: accelerator === "cpu" ? ["sd1"] : [],
                likely: [...arches.supported, ...arches.likely].filter((a) => accelerator !== "cpu" || a !== "sd1"),
                unsupported: arches.unsupported
              }
            : arches
      const def: Definition = {
        ...base,
        id,
        architectures,
        ...(id === "crispasr-cpu" ? { tasks: ["speech"] } : {}),
        automatic: accelerator === "cpu",
        name: base.name.replace("Vulkan", accelerator.toUpperCase()),
        platforms: [{ os: "win32", arch: "x64", accelerator }],
        runtime: { ...base.runtime!, executable, managed: true },
        notes: "Windows x64 preview",
        ...(id === "stable-diffusion.cpp-cpu"
          ? { tasks: ["image"], capabilities: ["image-edit"], companions: { image: [] } }
          : {})
      }
      const issue = validate(def)
      if (issue !== undefined) throw Error(id + ": " + issue)
      defs.set(id, def)
    }
  }
  const routing = Result.getOrThrowWith(
    readRouting(asText(routingText)),
    (e) => new Error(`routing table: ${e.message}`)
  )
  return {
    defs,
    routing:
      platform === "win32"
        ? {
            ...routing,
            rules: [
              {
                os: "win32",
                arch: "x64",
                prefer: [
                  "llama.cpp-cuda",
                  "stable-diffusion.cpp-cuda",
                  "whisper.cpp-cpu",
                  "crispasr-cpu",
                  "stable-diffusion.cpp-cpu",
                  "llama.cpp-cpu"
                ]
              },
              ...routing.rules
            ]
          }
        : routing
  }
}

const loadBuiltins = (): Builtins => (builtins ??= builtinsFor(process.platform))

// ---- the registry -------------------------------------------------------------------------------

/** Where custom definitions live. */
export const dir = (rootDir: string): string => join(rootDir, "backends.d")

const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** The set of backends: built-in plus custom (<root>/backends.d). */
export class Registry {
  constructor(
    private defs: Map<string, Definition>,
    private diagnostics: Array<string>,
    private routingTable: Routing,
    private dirPath: string
  ) {}

  /** Custom definition files that failed to load, each "<file>: <why>". */
  skipped(): Array<string> {
    return [...this.diagnostics]
  }

  routing(): Routing {
    return this.routingTable
  }

  /** The custom definitions directory, or "" for a registry of the built-ins alone. */
  customDir(): string {
    return this.dirPath
  }

  /** Re-reads the custom definitions in place. */
  reloadSync(rootDir: string): void {
    const fresh = loadSync(rootDir)
    this.defs = fresh.defs
    this.diagnostics = fresh.diagnostics
    this.routingTable = fresh.routingTable
    this.dirPath = fresh.dirPath
  }

  reload(rootDir: string): Effect.Effect<void> {
    return Effect.sync(() => this.reloadSync(rootDir))
  }

  get(id: string): Definition | undefined {
    return this.defs.get(id)
  }

  /** Every definition, built-ins first, then by id. */
  all(): Array<Definition> {
    return [...this.defs.values()].sort((a, b) =>
      a.builtIn !== b.builtIn ? (a.builtIn ? -1 : 1) : compareIds(a.id, b.id)
    )
  }
}

/** <dir>/*.json, sorted, dot files included. */
const jsonFiles = (d: string): Array<string> => {
  let names: Array<string>
  try {
    names = fs.readdirSync(d)
  } catch {
    return []
  }
  return names
    .filter((n) => n.endsWith(".json"))
    .map((n) => join(d, n))
    .sort(compareIds)
}

/** Reads and validates a custom definition file, or says what is wrong. */
export const readCustomSync = (path: string): Definition | BackendError => {
  let b: Uint8Array
  try {
    b = fs.readFileSync(path)
  } catch (e) {
    // Opening a directory succeeds and reading it fails; everything else fails at open.
    const op = typeof e === "object" && e !== null && "code" in e && e.code === "EISDIR" ? "read" : "open"
    return fail(pathError(op, path, e).message)
  }
  const r = decodeDefinition(b)
  if ("error" in r) return fail(`invalid backend definition: ${r.error}`)
  const problem = validate(r.definition)
  return problem === undefined ? r.definition : fail(problem)
}

/**
 * Reads the built-in definitions and the root's custom ones ("" for the built-ins alone). A broken
 * custom file is reported in skipped() and left out; it cannot shadow a built-in id.
 */
export const loadSync = (rootDir: string): Registry => {
  const b = loadBuiltins()
  const defs = new Map(b.defs)
  const diagnostics: Array<string> = []
  if (rootDir === "") return new Registry(defs, diagnostics, b.routing, "")
  const d = dir(rootDir)
  for (const f of jsonFiles(d)) {
    let r = readCustomSync(f)
    if (!(r instanceof BackendError) && defs.get(r.id)?.builtIn === true) {
      r = fail(`id ${quoted(r.id)} is a built-in backend`)
    }
    if (!(r instanceof BackendError) && basename(f) !== r.id + ".json") r = fail(`file name must be ${r.id}.json`)
    if (r instanceof BackendError) {
      diagnostics.push(`${basename(f)}: ${r.message}`)
      continue
    }
    defs.set(r.id, r)
  }
  return new Registry(defs, diagnostics, b.routing, d)
}

export const load = Effect.fnUntraced(function* (rootDir: string) {
  return loadSync(rootDir)
})

const executableFile = (path: string): boolean => {
  try {
    const st = fs.statSync(path)
    return st.isFile() && (process.platform === "win32" ? path.toLowerCase().endsWith(".exe") : (st.mode & 0o111) !== 0)
  } catch {
    return false
  }
}

/**
 * Registers a custom definition by writing <root>/backends.d/<id>.json. Registration is the only way
 * a backend joins; nothing a model download contains can register one. The definition registered
 * (builtIn false) is returned.
 */
export const add = Effect.fnUntraced(function* (rootDir: string, d: Definition) {
  const custom: Definition = { ...d, builtIn: false }
  const problem = validate(custom)
  if (problem !== undefined) return yield* fail(problem)
  if (loadBuiltins().defs.has(custom.id)) return yield* fail(`id ${quoted(custom.id)} is a built-in backend`)
  const command = custom.launch?.command ?? ""
  if (!executableFile(command)) return yield* fail(`launch.command ${command} is not an executable file`)
  const d2 = dir(rootDir)
  yield* Effect.try({
    try: () => fs.mkdirSync(d2, { recursive: true, mode: 0o700 }),
    catch: (e) => fail(pathError("mkdir", d2, e).message)
  })
  yield* safefile
    .writePrivateChecked(join(d2, custom.id + ".json"), marshalDefinition(custom) + "\n")
    .pipe(Effect.mapError((e) => fail(e.message)))
  return custom
})

const codeOf = (e: unknown): string => (typeof e === "object" && e !== null && "code" in e ? String(e.code) : "")

/**
 * Removes a file or an empty directory. When both unlink and rmdir fail, the rmdir error is reported
 * unless it is ENOTDIR. Returns the error, or undefined once removed.
 */
const osRemove = (path: string): unknown => {
  let unlinkErr: unknown
  try {
    fs.unlinkSync(path)
    return undefined
  } catch (e) {
    unlinkErr = e
  }
  try {
    fs.rmdirSync(path)
    return undefined
  } catch (e) {
    return codeOf(e) === "ENOTDIR" ? unlinkErr : e
  }
}

/**
 * Unregisters a custom backend: whether a file was removed. Selections that name it keep the id and
 * report it as unavailable.
 */
export const remove = Effect.fnUntraced(function* (rootDir: string, id: string) {
  if (!DEF_ID_RE.test(id)) return yield* fail(`invalid backend id ${quoted(id)}`)
  const path = join(dir(rootDir), id + ".json")
  return yield* Effect.try({
    try: () => {
      const err = osRemove(path)
      if (err === undefined) return true
      if (codeOf(err) === "ENOENT") return false
      throw err
    },
    // ENOTEMPTY (a directory with something in it) is the one rmdir adds to pathError's table.
    catch: (e) =>
      fail(codeOf(e) === "ENOTEMPTY" ? `remove ${path}: directory not empty` : pathError("remove", path, e).message)
  })
})
