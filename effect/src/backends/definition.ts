// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The backend registry (internal/backends/definition.go): versioned definitions of the engines
 * LocalBase can run models with, built in or registered by a person under <root>/backends.d.
 * Detection (detect.ts) informs; it never hides a backend or overrides a person's choice.
 *
 * Definitions are read as Go reads them (json.Decoder with DisallowUnknownFields, Go's error text)
 * and written as Go writes them (json.MarshalIndent), so either build reads the other's files.
 */
import { Data, Effect } from "effect"
import * as fs from "node:fs"
import { basename, isAbsolute, join } from "node:path"
import { pathError } from "../gguf/gguf.ts"
import * as J from "../models/gojson.ts"
import { TASKS, type Model } from "../models/model.ts"
import { goTrimSpace } from "../obs/otlpconfig.ts"
import * as safefile from "../safefile/safefile.ts"
import { goQuote } from "../termsafe/termsafe.ts"
import crispasrCpu from "../../../internal/backends/builtin/crispasr-cpu.json" with { type: "text" }
import crispasrMetal from "../../../internal/backends/builtin/crispasr-metal.json" with { type: "text" }
import crispasrVulkan from "../../../internal/backends/builtin/crispasr-vulkan.json" with { type: "text" }
import llamaCpu from "../../../internal/backends/builtin/llama.cpp-cpu.json" with { type: "text" }
import llamaCuda from "../../../internal/backends/builtin/llama.cpp-cuda.json" with { type: "text" }
import llamaMetal from "../../../internal/backends/builtin/llama.cpp-metal.json" with { type: "text" }
import llamaVulkan from "../../../internal/backends/builtin/llama.cpp-vulkan.json" with { type: "text" }
import onnxCpu from "../../../internal/backends/builtin/onnx-cpu.json" with { type: "text" }
import sdMetal from "../../../internal/backends/builtin/stable-diffusion.cpp-metal.json" with { type: "text" }
import sdVulkan from "../../../internal/backends/builtin/stable-diffusion.cpp-vulkan.json" with { type: "text" }
import ttsServer from "../../../internal/backends/builtin/tts-server.json" with { type: "text" }
import whisperMetal from "../../../internal/backends/builtin/whisper.cpp-metal.json" with { type: "text" }
import whisperVulkan from "../../../internal/backends/builtin/whisper.cpp-vulkan.json" with { type: "text" }
import routingText from "../../../internal/backends/routing.json" with { type: "text" }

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
  "kokoro-onnx/v1",
  "crispasr/v1",
  "process-openai/v1"
]

/**
 * Whether this build has code to start an adapter. A definition may name one it has none for, kept
 * for its metadata; a backend on such an adapter is never offered as able to run anything.
 */
export const startable = (adapter: string): boolean => adapter !== "kokoro-onnx/v1" && ADAPTERS.includes(adapter)

// ---- records ------------------------------------------------------------------------------------

/** One os/arch/accelerator a backend build runs on. */
export interface Platform {
  readonly os: string
  readonly arch: string
  /** metal | cuda | vulkan | cpu | ... */
  readonly accelerator: string
}

/** How a backend rates model architectures. */
export interface Architectures {
  /** loaded and qualified with this backend */
  readonly supported: ReadonlyArray<string>
  /** documented to work, not qualified here */
  readonly likely: ReadonlyArray<string>
  /** known not to work */
  readonly unsupported: ReadonlyArray<string>
}

/** Where a built-in backend's executable comes from. */
export interface Runtime {
  /** managed runtime package */
  readonly family: string
  /** file inside it */
  readonly executable: string
  /** a pinned package exists for this platform */
  readonly managed: boolean
}

/**
 * A declared admission estimate for a custom backend: demand = weights × weightsFactor + overheadGb.
 * assumption says, in words, what the numbers cover; it is shown with every estimate.
 */
export interface Memory {
  readonly weightsFactor: number
  readonly overheadGb: number
  readonly assumption: string
}

/** How a custom backend starts (process-openai/v1, or a built-in adapter with its own executable). */
export interface Launch {
  /** absolute path to an existing executable */
  readonly command: string
  /** templates: {model} {model_dir} {projector} {host} {port} {ctx} */
  readonly args: ReadonlyArray<string>
  readonly healthPath: string
  readonly memory: Memory | undefined
}

/** A definition's JSON fields, in Go's order. */
export interface DefinitionFields {
  readonly schema: string
  readonly id: string
  readonly name: string
  readonly engine: string
  readonly version: string
  readonly adapter: string
  readonly tasks: ReadonlyArray<string>
  readonly capabilities: ReadonlyArray<string>
  readonly formats: ReadonlyArray<string>
  readonly architectures: Architectures
  /** empty: no restriction declared */
  readonly precisions: ReadonlyArray<string>
  /** task or capability -> required artifact roles */
  readonly companions: Readonly<Record<string, ReadonlyArray<string>>>
  readonly platforms: ReadonlyArray<Platform>
  readonly runtime: Runtime | undefined
  readonly launch: Launch | undefined
  /**
   * false keeps a backend out of automatic selection (for example until a managed package is
   * pinned); it stays selectable. undefined is Go's nil: automatic.
   */
  readonly automatic: boolean | undefined
  /**
   * When set, automatic selection only for models whose tasks are all listed: a backend can be
   * qualified for one task and not another (CrispASR synthesis, not its recognition).
   */
  readonly automaticTasks: ReadonlyArray<string>
  readonly notes: string
}

/** A backend. builtIn is not part of its JSON. */
export interface Definition extends DefinitionFields {
  readonly builtIn: boolean
}

const strings = J.slice(J.string)

export const platformCodec: J.Codec<Platform> = J.struct<Platform>("Platform", "backends.Platform", {
  os: J.field(J.string),
  arch: J.field(J.string),
  accelerator: J.field(J.string)
})

const architecturesCodec = J.struct<Architectures>("Architectures", "backends.Architectures", {
  supported: J.field(strings, true),
  likely: J.field(strings, true),
  unsupported: J.field(strings, true)
})

const runtimeCodec = J.struct<Runtime>("Runtime", "backends.Runtime", {
  family: J.field(J.string),
  executable: J.field(J.string),
  managed: J.field(J.bool)
})

const memoryCodec = J.struct<Memory>("Memory", "backends.Memory", {
  weightsFactor: J.field(J.float64),
  overheadGb: J.field(J.float64),
  assumption: J.field(J.string)
})

const launchCodec = J.struct<Launch>("Launch", "backends.Launch", {
  command: J.field(J.string),
  args: J.field(strings),
  healthPath: J.field(J.string, true),
  memory: J.field(J.ptr(memoryCodec), true)
})

/** encoding/json of a Definition (BuiltIn is `json:"-"`). */
export const definitionCodec: J.Codec<DefinitionFields> = J.struct<DefinitionFields>(
  "Definition",
  "backends.Definition",
  {
    schema: J.field(J.string),
    id: J.field(J.string),
    name: J.field(J.string),
    engine: J.field(J.string),
    version: J.field(J.string, true),
    adapter: J.field(J.string),
    tasks: J.field(strings),
    capabilities: J.field(strings),
    formats: J.field(strings),
    architectures: J.field(architecturesCodec),
    precisions: J.field(strings, true),
    companions: J.field(J.stringMap(strings), true),
    platforms: J.field(J.slice(platformCodec)),
    runtime: J.field(J.ptr(runtimeCodec), true),
    launch: J.field(J.ptr(launchCodec), true),
    automatic: J.field(J.ptr(J.bool), true),
    automaticTasks: J.field(strings, true),
    notes: J.field(J.string, true)
  }
)

/** A definition with Go's zero values for every field not given. */
export const definition = (d: Partial<Definition> = {}): Definition => ({
  ...definitionCodec.zero(),
  builtIn: false,
  ...d
})

/** A launch with Go's zero values for every field not given. */
export const launch = (l: Partial<Launch> = {}): Launch => ({
  command: "",
  args: J.NIL,
  healthPath: "",
  memory: undefined,
  ...l
})

/** json.Marshal of a definition. */
export const marshalDefinition = (d: DefinitionFields): string => J.marshal(d, definitionCodec)

/** json.MarshalIndent(d, "", "  "), as Add writes the file. */
export const marshalDefinitionIndent = (d: DefinitionFields): string => J.marshalIndent(d, definitionCodec)

/**
 * json.NewDecoder with DisallowUnknownFields, Decode into a Definition: the definition, or Go's
 * error text (unknown fields, wrong types, syntax).
 */
export const decodeDefinition = (
  b: string | Uint8Array,
  builtIn = false
): { readonly definition: Definition } | { readonly error: string } => {
  const r = J.decode(b, definitionCodec, { disallowUnknownFields: true })
  return r.err === undefined ? { definition: { ...r.value, builtIn } } : { error: r.err.message }
}

// ---- validation ---------------------------------------------------------------------------------

const DEF_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/

const byteLength = (s: string): number => Buffer.byteLength(s, "utf8")

/** Checks a definition: Go's error text, or undefined when it is valid. */
export const validate = (d: Definition): string | undefined => {
  if (d.schema !== SCHEMA) return `schema must be ${goQuote(SCHEMA)}`
  if (!DEF_ID_RE.test(d.id)) return `id ${goQuote(d.id)} must be lowercase letters, digits, '.', '_' or '-'`
  if (goTrimSpace(d.name) === "" || byteLength(d.name) > 80) return "name is required (at most 80 characters)"
  if (!DEF_ID_RE.test(d.engine)) return "engine must be a lowercase identifier"
  if (!ADAPTERS.includes(d.adapter)) {
    return `adapter ${goQuote(d.adapter)} is not an interface this LocalBase implements (${ADAPTERS.join(", ")})`
  }
  if (d.tasks.length === 0) return "tasks must list at least one task"
  if (d.formats.length === 0) return "formats must list at least one format"
  if (d.platforms.length === 0) return "platforms must list at least one platform"
  for (const t of d.tasks) if (!TASKS.includes(t)) return `unknown task ${goQuote(t)}`
  for (const t of d.automaticTasks) {
    if (!d.tasks.includes(t)) return `automaticTasks lists ${goQuote(t)}, which is not one of the backend's tasks`
  }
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
      if (m === undefined || m.weightsFactor < 1 || m.overheadGb < 0 || goTrimSpace(m.assumption) === "") {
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

/** Whether routing may pick this backend for a model. */
export const automaticFor = (d: Definition, m: Model): boolean => {
  if (!automatic(d)) return false
  if (d.automaticTasks.length === 0) return true
  return m.tasks.every((t) => d.automaticTasks.includes(t))
}

/** Task or capability support. */
export const supports = (d: Definition, taskOrCapability: string): boolean =>
  d.tasks.includes(taskOrCapability) || d.capabilities.includes(taskOrCapability)

// ---- errors -------------------------------------------------------------------------------------

/** A definition that cannot be read, registered or removed: Go's error text. */
export class BackendError extends Data.TaggedError("BackendError")<{ readonly message: string }> {}

const fail = (message: string) => new BackendError({ message })

// ---- the built-ins ------------------------------------------------------------------------------

/** A file imported `with { type: "text" }`: TypeScript types a .json import as its data, Bun gives its text. */
const asText = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v))

/** builtin/*.json in Go's embed order (by file name). */
const BUILTIN_FILES: ReadonlyArray<readonly [string, unknown]> = [
  ["crispasr-cpu.json", crispasrCpu],
  ["crispasr-metal.json", crispasrMetal],
  ["crispasr-vulkan.json", crispasrVulkan],
  ["llama.cpp-cpu.json", llamaCpu],
  ["llama.cpp-cuda.json", llamaCuda],
  ["llama.cpp-metal.json", llamaMetal],
  ["llama.cpp-vulkan.json", llamaVulkan],
  ["onnx-cpu.json", onnxCpu],
  ["stable-diffusion.cpp-metal.json", sdMetal],
  ["stable-diffusion.cpp-vulkan.json", sdVulkan],
  ["tts-server.json", ttsServer],
  ["whisper.cpp-metal.json", whisperMetal],
  ["whisper.cpp-vulkan.json", whisperVulkan]
]

/** The names of the built-in definition files this build embeds. */
export const BUILTIN_FILE_NAMES: ReadonlyArray<string> = BUILTIN_FILES.map(([name]) => name)

/** One routing rule: on os/arch, the order automatic selection tries backends. */
export interface RoutingRule {
  readonly os: string
  readonly arch: string
  readonly prefer: ReadonlyArray<string>
}

/** The versioned rule table (routing.json). */
export interface Routing {
  readonly schema: string
  readonly rules: ReadonlyArray<RoutingRule>
}

const routingCodec = J.struct<Routing>("routing", "backends.routing", {
  schema: J.field(J.string),
  rules: J.field(
    J.slice(
      J.struct<RoutingRule>(
        "",
        'struct { OS string "json:\\"os\\""; Arch string "json:\\"arch\\""; Prefer []string "json:\\"prefer\\"" }',
        {
          os: J.field(J.string),
          arch: J.field(J.string),
          prefer: J.field(strings)
        }
      )
    )
  )
})

interface Builtins {
  readonly defs: ReadonlyMap<string, Definition>
  readonly routing: Routing
}

let builtins: Builtins | undefined

/**
 * The embedded definitions and routing table, decoded and validated once. They ship with the build,
 * so one that does not load is a bug (Go's Load returns it as an error every time).
 */
export const builtinsFor = (platform: string): Builtins => {
  const defs = new Map<string, Definition>()
  for (const [name, raw] of BUILTIN_FILES) {
    const r = decodeDefinition(asText(raw), true)
    if ("error" in r) throw new Error(`built-in backend ${name}: ${r.error}`)
    const problem = validate(r.definition)
    if (problem !== undefined) throw new Error(`built-in backend ${name}: ${problem}`)
    const def = r.definition
    defs.set(def.id, def)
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
  const routing = J.decode(asText(routingText), routingCodec, { disallowUnknownFields: true })
  if (routing.err !== undefined || routing.value.schema !== "localbase.routing/v1") {
    throw new Error(`routing table: ${routing.err?.message ?? "<nil>"}`)
  }
  return {
    defs,
    routing:
      platform === "win32"
        ? {
            ...routing.value,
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
              ...routing.value.rules
            ]
          }
        : routing.value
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

  /** The routing table. */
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

  /** {@link reloadSync} as an Effect. */
  reload(rootDir: string): Effect.Effect<void> {
    return Effect.sync(() => this.reloadSync(rootDir)).pipe(Effect.withSpan("backends.reload"))
  }

  /** A definition, or undefined. */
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

/** Glob(<dir>/*.json), sorted: dot files included, as Go's Match lets `*` match a leading dot. */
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

/** Reads and validates a custom definition file: the definition, or Go's error text. */
export const readCustomSync = (path: string): Definition | BackendError => {
  let b: Uint8Array
  try {
    b = fs.readFileSync(path)
  } catch (e) {
    // os.ReadFile names a directory at read, everything else at open.
    const op = typeof e === "object" && e !== null && "code" in e && e.code === "EISDIR" ? "read" : "open"
    return fail(pathError(op, path, e).message)
  }
  const r = decodeDefinition(b)
  if ("error" in r) return fail(`invalid backend definition: ${r.error}`)
  const problem = validate(r.definition)
  return problem === undefined ? r.definition : fail(problem)
}

/** {@link readCustomSync} as an Effect. */
export const readCustom = Effect.fn("backends.readCustom")(function* (path: string) {
  const r = readCustomSync(path)
  if (r instanceof BackendError) return yield* r
  return r
})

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
      r = fail(`id ${goQuote(r.id)} is a built-in backend`)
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

/** {@link loadSync} as an Effect. */
export const load = Effect.fn("backends.load")(function* (rootDir: string) {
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
export const add = Effect.fn("backends.add")(function* (rootDir: string, d: Definition) {
  const custom: Definition = { ...d, builtIn: false }
  const problem = validate(custom)
  if (problem !== undefined) return yield* fail(problem)
  if (loadBuiltins().defs.has(custom.id)) return yield* fail(`id ${goQuote(custom.id)} is a built-in backend`)
  const command = custom.launch?.command ?? ""
  if (!executableFile(command)) return yield* fail(`launch.command ${command} is not an executable file`)
  const d2 = dir(rootDir)
  yield* Effect.try({
    try: () => fs.mkdirSync(d2, { recursive: true, mode: 0o700 }),
    catch: (e) => fail(pathError("mkdir", d2, e).message)
  })
  yield* safefile
    .writePrivateChecked(join(d2, custom.id + ".json"), marshalDefinitionIndent(custom) + "\n")
    .pipe(Effect.mapError((e) => fail(e.message)))
  return custom
})

const codeOf = (e: unknown): string => (typeof e === "object" && e !== null && "code" in e ? String(e.code) : "")

/**
 * Go's os.Remove: unlink, and failing that rmdir (so an empty directory goes too). When both fail, the
 * rmdir error is reported unless it is ENOTDIR. Returns the error, or undefined once removed.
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
export const remove = Effect.fn("backends.remove")(function* (rootDir: string, id: string) {
  if (!DEF_ID_RE.test(id)) return yield* fail(`invalid backend id ${goQuote(id)}`)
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
