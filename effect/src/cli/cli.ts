// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LocalBase's command framework (internal/cli): a command tree, GNU-style flags, and the TS CLI's
 * output contract.
 *
 * - Global options (--root, --json, --non-interactive) may appear anywhere.
 * - --json prints one envelope on stdout: {"data":...,"ok":true} or
 *   {"error":{"code","message"},"ok":false}; human text goes to stderr.
 * - Exit codes: 0 success, 1 operational failure, 2 invalid input.
 * - Options: --name=value, --name value, --flag, --no-flag; -y style aliases.
 *
 * A command's run is an Effect; it runs in the fiber that runs the App, so it has the services and
 * the interruption of whoever called {@link App.run} (Go's App.Context).
 */
import { Data, Effect } from "effect"
import { boundedText } from "../obs/event.ts"
import { marshalGo } from "../obs/json.ts"
import { trimWhitespace } from "../obs/otlpconfig.ts"
import { printable } from "../termsafe/termsafe.ts"
import { errorText, findError, shown, shownMessage } from "./printable.ts"

/** Invalid command input (exit 2, code invalid_input). */
export class InputError extends Data.TaggedError("InputError")<{ readonly message: string }> {}

/** An InputError with this message. */
export const inputf = (message: string): InputError => new InputError({ message })

const MIN_INT64 = -(2n ** 63n)
const MAX_INT64 = 2n ** 63n - 1n

/**
 * Gives a command's failure a stable reason, added to its JSON error and printed after its message.
 * The message itself does not change.
 */
export class ReasonedError extends Data.TaggedError("ReasonedError")<{
  readonly err: unknown
  readonly reason: string
}> {
  override get message() {
    return errorText(this.err)
  }
}

/** Where output goes: process.stdout, or a buffer in a test. */
export interface Writer {
  write(chunk: string): unknown
}

/** One flag. */
export interface Option {
  readonly name: string
  /** A single letter, used as -x. */
  readonly alias?: string
  readonly bool?: boolean
  readonly repeatable?: boolean
  /** The placeholder in help, such as <path>. */
  readonly value?: string
  readonly help?: string
  readonly default?: string
}

/** Global options every command accepts. */
export interface Global {
  root: string
  json: boolean
  nonInteractive: boolean
}

/** A leaf command or a group (no run, sub set). */
export interface Command<R = never> {
  readonly name: string
  readonly summary?: string
  /** Positional usage, such as "<model-id>". */
  readonly usage?: string
  readonly options?: ReadonlyArray<Option>
  readonly minArgs?: number
  readonly maxArgs?: number
  /** The one positional is an id this tool generates, which may start with '-'. */
  readonly idArg?: boolean
  readonly examples?: ReadonlyArray<string>
  readonly run?: (c: Ctx) => Effect.Effect<unknown, unknown, R>
  readonly sub?: ReadonlyArray<Command<R>>
  /** A non-zero exit with a success envelope (doctor, smoke). */
  readonly exitCodeFor?: (data: unknown) => number
  /** Replaces exit code 2 for bad input (TS inputErrorExitCode). */
  readonly inputExitCode?: number
}

const inputExit = (c: Command<unknown>) =>
  c.inputExitCode !== undefined && c.inputExitCode !== 0 ? c.inputExitCode : 2

const find = <R>(c: Command<R>, name: string): Command<R> | undefined => c.sub?.find((s) => s.name === name)

/** A command invocation. */
export class Ctx {
  args: Array<string> = []
  values = new Map<string, Array<string>>()
  bools = new Map<string, boolean>()
  streamingOK = false

  constructor(
    readonly global: Global,
    readonly stdout: Writer,
    readonly stderr: Writer,
    readonly path: ReadonlyArray<string> = []
  ) {}

  /** The last value of an option, or its default, or "". */
  string(name: string): string {
    const v = this.values.get(name)
    return v === undefined || v.length === 0 ? "" : (v[v.length - 1] ?? "")
  }

  /** Whether the option was given (a value option or a flag in either polarity). */
  has(name: string): boolean {
    return this.values.has(name) || this.bools.has(name)
  }

  /** Every value of a repeatable option. */
  strings(name: string): ReadonlyArray<string> {
    return this.values.get(name) ?? []
  }

  /** A flag's value (false when absent). */
  bool(name: string): boolean {
    return this.bools.get(name) ?? false
  }

  /** A flag's value, or undefined when it wasn't given. */
  optBool(name: string): boolean | undefined {
    return this.bools.get(name)
  }

  /**
   * An integer option, or undefined when absent; fails as Go's strconv.Atoi of
   * strings.TrimSpace does: any int64 is accepted (one past 2^53 comes back rounded, which only a
   * caller's range check sees), and a BOM is not space.
   */
  int(name: string): Effect.Effect<number | undefined, InputError> {
    if (!this.has(name)) return Effect.succeed(undefined)
    const s = trimWhitespace(this.string(name))
    const ok = /^[+-]?\d+$/.test(s) && BigInt(s) >= MIN_INT64 && BigInt(s) <= MAX_INT64
    return ok ? Effect.succeed(Number(s) + 0) : Effect.fail(inputf(`--${name} must be an integer`)) // + 0: no -0
  }

  /**
   * Human output: stdout normally, stderr under --json so stdout carries only the envelope. Values
   * are escaped; the template's own text isn't.
   */
  info(strings: TemplateStringsArray, ...values: ReadonlyArray<unknown>): void {
    ;(this.global.json ? this.stderr : this.stdout).write(shown(strings, values) + "\n")
  }

  /** A human message on stderr, with or without --json (TS output.error). Values are escaped. */
  error(strings: TemplateStringsArray, ...values: ReadonlyArray<unknown>): void {
    this.stderr.write(shown(strings, values) + "\n")
  }

  /** Stdout even under --json, for what a command is asked to hand over, like a snippet. */
  out(strings: TemplateStringsArray, ...values: ReadonlyArray<unknown>): void {
    this.stdout.write(shown(strings, values) + "\n")
  }

  /** Marks a command that writes its own JSON lines (logs --follow, serve), so no envelope is printed. */
  streaming(): void {
    this.streamingOK = true
  }

  /**
   * One JSON value as a line on stdout (streaming commands), as json.Marshal writes it: a plain
   * object is a map (keys sorted), a struct or class instance a struct (keys in order).
   */
  line(v: unknown): void {
    this.stdout.write(marshalGo(v) + "\n")
  }
}

const GLOBAL_OPTIONS: ReadonlyArray<Option> = [
  { name: "root", value: "<path>", help: "LocalBase data directory" },
  { name: "non-interactive", bool: true, help: "Never open interactive prompts" },
  { name: "json", bool: true, help: "Emit machine-readable JSON" }
]

/** The envelope's error detail, keys in Go's (sorted) order. */
const detail = (code: string, message: string, reason: string) =>
  reason === "" ? { code, message } : { code, message, reason }

/** A CLI program. */
export class App<R = never> {
  /** The failing command's ReasonedError reason, for fail. */
  private reason = ""
  name: string
  version: string
  summary: string
  /** What --version --json reports (default: only the version). */
  versionDetails: (() => unknown) | undefined
  root: Command<R>
  /** May replace a command's failure with one that says it in plain words, before it is printed. */
  explainError: ((err: unknown) => unknown) | undefined
  /** Runs when no command is given (TS: configure). */
  default: string
  stdout: Writer
  stderr: Writer

  constructor(o: {
    readonly name: string
    readonly version?: string
    readonly summary?: string
    readonly versionDetails?: () => unknown
    readonly root: Command<R>
    readonly explainError?: (err: unknown) => unknown
    readonly default?: string
    readonly stdout?: Writer
    readonly stderr?: Writer
  }) {
    this.name = o.name
    this.version = o.version ?? ""
    this.summary = o.summary ?? ""
    this.versionDetails = o.versionDetails
    this.root = o.root
    this.explainError = o.explainError
    this.default = o.default ?? ""
    this.stdout = o.stdout ?? process.stdout
    this.stderr = o.stderr ?? process.stderr
  }

  private writeEnvelope(v: unknown): void {
    this.stdout.write(marshalGo(v) + "\n")
  }

  private fail(
    json: boolean,
    code: string,
    err: unknown,
    exit: number,
    help: Command<R> | undefined,
    path: ReadonlyArray<string>
  ) {
    const raw = errorText(err)
    // TS redacts every CLI error message like an external log text.
    const message = boundedText(raw, 2048)
    if (json) this.writeEnvelope({ error: detail(code, message, this.reason), ok: false })
    // The envelope's JSON encoding keeps its message safe, and a script may compare it.
    this.stderr.write(`Error: ${shownMessage(err, raw, message)}\n`)
    if (this.reason !== "") this.stderr.write(`Reason: ${printable(this.reason)}\n`)
    if (help !== undefined) this.stderr.write(this.help(help, path) + "\n")
    return exit
  }

  /** Runs args and returns the exit code. */
  run(args: ReadonlyArray<string>): Effect.Effect<number, never, R> {
    const self = this
    return Effect.gen(function* () {
      self.reason = ""
      const split = splitGlobals(args)
      if (split instanceof InputError) return self.fail(hasJson(args), "invalid_input", split, 2, self.root, [])
      const { global: g } = split
      let rest = split.rest
      if (rest.length === 1 && (rest[0] === "--version" || rest[0] === "-v")) {
        if (g.json) {
          const data = self.versionDetails !== undefined ? self.versionDetails() : { version: self.version }
          self.writeEnvelope({ data, ok: true })
        } else {
          self.stdout.write(self.version + "\n")
        }
        return 0
      }
      let cmd = self.root
      let path: Array<string> = []
      let i = 0
      for (; i < rest.length; i++) {
        const tok = rest[i] ?? ""
        if (tok.startsWith("-") || (cmd.run !== undefined && find(cmd, tok) === undefined)) break
        const next = find(cmd, tok)
        if (next === undefined) break
        cmd = next
        path = [...path, tok]
      }
      rest = rest.slice(i)
      if (helpRequested(rest)) return self.printHelp(g.json, cmd, path)
      if (cmd.run === undefined) {
        const first = rest[0]
        const fallback = self.default === "" ? undefined : find(self.root, self.default)
        if (path.length === 0 && (first === undefined || first.startsWith("-")) && fallback !== undefined) {
          cmd = fallback
          path = [self.default]
        } else if (first === undefined) {
          return self.printHelp(g.json, cmd, path)
        } else {
          return self.fail(g.json, "invalid_input", new Error("Unknown command: " + first), 2, cmd, path)
        }
      }
      const run = cmd.run
      if (run === undefined) return self.printHelp(g.json, cmd, path)
      const ctx = new Ctx(g, self.stdout, self.stderr, path)
      const parsed = parseOptions(ctx, cmd, rest)
      if (parsed !== undefined) return self.fail(g.json, "invalid_input", parsed, inputExit(cmd), cmd, path)
      const result = yield* Effect.result(run(ctx))
      if (result._tag === "Failure") {
        let err: unknown = result.failure
        const input = findError(err, (x): x is InputError => x instanceof InputError)
        if (input !== undefined) {
          return self.fail(g.json, "invalid_input", new Error(input.message), inputExit(cmd), cmd, path)
        }
        if (self.explainError !== undefined) err = self.explainError(err)
        const reasoned = findError(err, (x): x is ReasonedError => x instanceof ReasonedError)
        const reason = reasoned?.reason ?? ""
        if (ctx.streamingOK && g.json) {
          // Bounded and redacted as fail() does: the JSON line is no way around it.
          ctx.line({ error: detail("operational_error", boundedText(errorText(err), 2048), reason), event: "error" })
          return 1
        }
        self.reason = reason
        return self.fail(g.json, "operational_error", err, 1, undefined, path)
      }
      let data = result.success
      if (g.json && !ctx.streamingOK) {
        if (data === undefined || data === null) data = {}
        self.writeEnvelope({ data, ok: true })
      }
      return cmd.exitCodeFor !== undefined ? cmd.exitCodeFor(data) : 0
    })
  }

  private printHelp(json: boolean, cmd: Command<R>, path: ReadonlyArray<string>): number {
    const text = this.help(cmd, path)
    if (json) this.writeEnvelope({ data: { help: text }, ok: true })
    else this.stdout.write(text + "\n")
    return 0
  }

  help(cmd: Command<R>, path: ReadonlyArray<string>): string {
    let b = ""
    if (path.length === 0) b += `${this.summary} (${this.name} v${this.version})\n\n`
    else if (cmd.summary !== undefined && cmd.summary !== "") b += `${cmd.summary}\n\n`
    const usage = [this.name, ...path, "[OPTIONS]"]
    if (cmd.sub !== undefined && cmd.sub.length > 0) usage.push(cmd.sub.map((s) => s.name).join("|"))
    if (cmd.usage !== undefined && cmd.usage !== "") usage.push(cmd.usage)
    b += `USAGE ${usage.join(" ")}\n\nOPTIONS\n\n`
    const opts = [...GLOBAL_OPTIONS, ...(cmd.options ?? [])]
    const label = (o: Option) => {
      let l = "--" + o.name
      if (o.alias !== undefined && o.alias !== "") l = "-" + o.alias + ", " + l
      if (o.bool !== true) l += "=" + (o.value !== undefined && o.value !== "" ? o.value : "<value>")
      return l
    }
    const width = Math.max(0, ...opts.map((o) => label(o).length))
    for (const o of opts) b += `  ${label(o).padStart(width)}    ${o.help ?? ""}\n`
    if (cmd.sub !== undefined && cmd.sub.length > 0) {
      b += "\nCOMMANDS\n\n"
      const w = Math.max(0, ...cmd.sub.map((s) => s.name.length))
      for (const s of cmd.sub) b += `  ${s.name.padStart(w)}    ${s.summary ?? ""}\n`
      b += `\nUse ${[this.name, ...path].join(" ")} <command> --help for more information about a command.\n`
    }
    if (cmd.examples !== undefined && cmd.examples.length > 0) {
      b += "\nEXAMPLES\n\n"
      for (const e of cmd.examples) b += `  ${e}\n`
    }
    return b + "\nLicense: AGPL-3.0-or-later · Source: https://github.com/timsexperiments/LocalBase"
  }
}

const hasJson = (args: ReadonlyArray<string>): boolean => {
  for (const a of args) {
    if (a === "--") return false
    if (a === "--json") return true
  }
  return false
}

const helpRequested = (args: ReadonlyArray<string>): boolean => {
  for (const a of args) {
    if (a === "--") return false
    if (a === "--help" || a === "-h") return true
  }
  return false
}

/** Removes the global options from anywhere before "--". */
const splitGlobals = (
  args: ReadonlyArray<string>
): { readonly global: Global; readonly rest: Array<string> } | InputError => {
  const g: Global = { root: "", json: false, nonInteractive: false }
  const rest: Array<string> = []
  let literal = false
  for (let i = 0; i < args.length; i++) {
    const t = args[i] ?? ""
    if (t === "--") literal = true
    if (literal) {
      rest.push(t)
      continue
    }
    if (t === "--json") {
      g.json = true
      g.nonInteractive = true
    } else if (t === "--non-interactive") {
      g.nonInteractive = true
    } else if (t.startsWith("--json=") || t.startsWith("--non-interactive=")) {
      return inputf(`${t.split("=")[0]} does not accept a value`)
    } else if (t === "--root") {
      const next = args[i + 1]
      if (next === undefined || next.startsWith("-")) return inputf("--root requires a value")
      g.root = next
      i++
    } else if (t.startsWith("--root=")) {
      g.root = t.slice("--root=".length)
    } else {
      rest.push(t)
    }
  }
  return { global: g, rest }
}

/** Fills c from args, or returns what is wrong with them. */
const parseOptions = <R>(c: Ctx, cmd: Command<R>, args: ReadonlyArray<string>): InputError | undefined => {
  c.values = new Map()
  c.bools = new Map()
  const byName = new Map<string, Option>()
  for (const o of cmd.options ?? []) {
    byName.set("--" + o.name, o)
    if (o.alias !== undefined && o.alias !== "") byName.set("-" + o.alias, o)
  }
  let literal = false
  for (let i = 0; i < args.length; i++) {
    const t = args[i] ?? ""
    if (t === "--" && !literal) {
      literal = true
      continue
    }
    if (literal || !t.startsWith("-") || t === "-") {
      c.args.push(t)
      continue
    }
    const eq = t.indexOf("=")
    const name = eq < 0 ? t : t.slice(0, eq)
    let value = eq < 0 ? "" : t.slice(eq + 1)
    const hasValue = eq >= 0
    if (name.startsWith("--no-")) {
      const o = byName.get("--" + name.slice("--no-".length))
      if (o === undefined || o.bool !== true) return inputf(`Unknown option: ${name}`)
      if (hasValue) return inputf(`${name} does not accept a value`)
      c.bools.set(o.name, false)
      continue
    }
    const o = byName.get(name)
    if (o === undefined) {
      if (cmd.idArg === true) {
        c.args.push(t)
        continue
      }
      if ((cmd.maxArgs ?? 0) > 0) {
        return inputf(`Unknown option: ${name}. If it is a value that starts with '-', write -- before it.`)
      }
      return inputf(`Unknown option: ${name}`)
    }
    if (o.bool === true) {
      if (hasValue) return inputf(`${name} does not accept a value`)
      c.bools.set(o.name, true)
      continue
    }
    if (!hasValue) {
      const next = args[i + 1]
      if (next === undefined || (next.startsWith("-") && next !== "-")) return inputf(`${name} requires a value`)
      value = next
      i++
    }
    if (o.repeatable === true) c.values.set(o.name, [...(c.values.get(o.name) ?? []), value])
    else c.values.set(o.name, [value])
  }
  for (const o of cmd.options ?? []) {
    if (o.default !== undefined && o.default !== "" && !c.has(o.name)) c.values.set(o.name, [o.default])
  }
  if (c.args.length < (cmd.minArgs ?? 0) || c.args.length > (cmd.maxArgs ?? 0)) {
    return inputf(`Invalid positional arguments for ${c.path.join(" ")}`)
  }
  return undefined
}

/** A comma-separated option split into trimmed, non-empty values. */
export const splitList = (s: string): Array<string> =>
  s
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "")

/** A record's keys in order. */
export const sortedKeys = (m: Readonly<Record<string, unknown>>): Array<string> => Object.keys(m).sort()
