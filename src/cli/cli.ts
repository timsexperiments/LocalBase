// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The command framework: a command tree, GNU-style flags and one output contract.
 *
 * - --root, --json and --non-interactive may appear anywhere.
 * - --json prints one envelope on stdout: {"data":...,"ok":true} or
 *   {"error":{"code","message"},"ok":false}; text for people goes to stderr.
 * - Exit codes: 0 success, 1 operational failure, 2 invalid input.
 */
import { Data, Effect } from "effect"
import { boundedText, withoutCredentials } from "../obs/event.ts"
import { stringifyOrdered } from "../shared/json.ts"
import { errorText } from "../shared/errors.ts"
import { printable } from "../termsafe/termsafe.ts"
import { findError, shown, shownMessage } from "./printable.ts"

/** Invalid command input (exit 2, code invalid_input). */
export class InputError extends Data.TaggedError("InputError")<{ readonly message: string }> {}

export const inputf = (message: string): InputError => new InputError({ message })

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

/** Options every command accepts. */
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
  /** Replaces exit code 2 for bad input. */
  readonly inputExitCode?: number
}

const inputExit = (c: Command<unknown>) =>
  c.inputExitCode !== undefined && c.inputExitCode !== 0 ? c.inputExitCode : 2

const find = <R>(c: Command<R>, name: string): Command<R> | undefined => c.sub?.find((s) => s.name === name)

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

  /** An integer option, or undefined when absent. */
  int(name: string): Effect.Effect<number | undefined, InputError> {
    if (!this.has(name)) return Effect.succeed(undefined)
    const s = this.string(name).trim()
    const n = Number(s)
    return /^[+-]?\d+$/.test(s) && Number.isSafeInteger(n)
      ? Effect.succeed(n + 0) // no -0
      : Effect.fail(inputf(`--${name} must be an integer`))
  }

  /**
   * Human output: stdout normally, stderr under --json so stdout carries only the envelope. Values
   * are escaped; the template's own text isn't.
   */
  info(strings: TemplateStringsArray, ...values: ReadonlyArray<unknown>): void {
    ;(this.global.json ? this.stderr : this.stdout).write(shown(strings, values) + "\n")
  }

  /** A message for a person on stderr, with or without --json. Values are escaped. */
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

  /** One JSON value as a line on stdout, for streaming commands. */
  line(v: unknown): void {
    this.stdout.write(stringifyOrdered(v) + "\n")
  }
}

const GLOBAL_OPTIONS: ReadonlyArray<Option> = [
  { name: "root", value: "<path>", help: "LocalBase data directory" },
  { name: "non-interactive", bool: true, help: "Never open interactive prompts" },
  { name: "json", bool: true, help: "Emit machine-readable JSON" }
]

const detail = (code: string, message: string, reason: string) =>
  reason === "" ? { code, message } : { code, message, reason }

/** A command's failure as fail() prints it. */
interface Failure<R> {
  readonly json: boolean
  readonly code: "invalid_input" | "operational_error"
  readonly err: unknown
  readonly exit: number
  readonly reason?: string
  /** The command whose help follows a usage mistake. */
  readonly help?: { readonly command: Command<R>; readonly path: ReadonlyArray<string> }
}

/** An InputError is this program's own words about the command line or a settings file, never a request's content. */
const redacted = (err: unknown): string =>
  (err instanceof InputError ? withoutCredentials : boundedText)(errorText(err), 2048)

export class App<R = never> {
  name: string
  version: string
  summary: string
  /** What --version --json reports (default: only the version). */
  versionDetails: (() => unknown) | undefined
  root: Command<R>
  /** May replace a command's failure with one in plain words, before it is printed. */
  explainError: ((err: unknown) => unknown) | undefined
  /** Checked before a command runs, but not before its help. */
  prepare: Effect.Effect<void, InputError>
  /** Runs when no command is given. */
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
    readonly prepare?: Effect.Effect<void, InputError>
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
    this.prepare = o.prepare ?? Effect.void
    this.default = o.default ?? ""
    this.stdout = o.stdout ?? process.stdout
    this.stderr = o.stderr ?? process.stderr
  }

  private writeEnvelope(v: unknown): void {
    this.stdout.write(stringifyOrdered(v) + "\n")
  }

  private fail(f: Failure<R>): number {
    const raw = errorText(f.err)
    const message = redacted(f.err)
    const reason = f.reason ?? ""
    if (f.json) this.writeEnvelope({ error: detail(f.code, message, reason), ok: false })
    // The envelope's JSON encoding keeps its message safe, and a script may compare it.
    this.stderr.write(`Error: ${shownMessage(f.err, raw, message)}\n`)
    if (reason !== "") this.stderr.write(`Reason: ${printable(reason)}\n`)
    if (f.help !== undefined) this.stderr.write(this.help(f.help.command, f.help.path) + "\n")
    return f.exit
  }

  private printVersion(json: boolean): number {
    if (json) this.writeEnvelope({ data: this.versionDetails?.() ?? { version: this.version }, ok: true })
    else this.stdout.write(this.version + "\n")
    return 0
  }

  /** The command the leading words name, and the arguments left for it. */
  private resolve(args: ReadonlyArray<string>) {
    let command = this.root
    const path: Array<string> = []
    for (const word of args) {
      const next = word.startsWith("-") ? undefined : find(command, word)
      if (next === undefined) break
      command = next
      path.push(word)
    }
    return { command, path, rest: args.slice(path.length) }
  }

  /** Runs args and returns the exit code. */
  run(args: ReadonlyArray<string>): Effect.Effect<number, never, R> {
    const self = this
    return Effect.gen(function* () {
      const split = splitGlobals(args)
      if (split instanceof InputError) {
        const help = { command: self.root, path: [] }
        return self.fail({ json: hasJson(args), code: "invalid_input", err: split, exit: 2, help })
      }
      const { global: g } = split
      if (split.rest.length === 1 && (split.rest[0] === "--version" || split.rest[0] === "-v")) {
        return self.printVersion(g.json)
      }
      let { command, path, rest } = self.resolve(split.rest)
      if (helpRequested(rest)) return self.printHelp(g.json, command, path)
      if (command.run === undefined) {
        const first = rest[0]
        const fallback = find(self.root, self.default)
        if (path.length === 0 && (first === undefined || first.startsWith("-")) && fallback !== undefined) {
          command = fallback
          path = [self.default]
        } else if (first !== undefined) {
          const err = new Error("Unknown command: " + first)
          return self.fail({ json: g.json, code: "invalid_input", err, exit: 2, help: { command, path } })
        }
      }
      if (command.run === undefined) return self.printHelp(g.json, command, path)
      const help = { command, path }
      const invalid = (err: unknown) =>
        self.fail({ json: g.json, code: "invalid_input", err, exit: inputExit(command), help })
      const ctx = new Ctx(g, self.stdout, self.stderr, path)
      const unparsed = parseOptions(ctx, command, rest)
      if (unparsed !== undefined) return invalid(unparsed)
      const result = yield* Effect.result(
        Effect.andThen(self.prepare, command.run(ctx)).pipe(Effect.withSpan(`cli.${path.join(".")}`))
      )
      if (result._tag === "Failure") {
        let err: unknown = result.failure
        const input = findError(err, (x): x is InputError => x instanceof InputError)
        if (input !== undefined) return invalid(input)
        if (self.explainError !== undefined) err = self.explainError(err)
        const reason = findError(err, (x): x is ReasonedError => x instanceof ReasonedError)?.reason ?? ""
        if (ctx.streamingOK && g.json) {
          // Redacted as fail() does: the JSON line is no way around it.
          ctx.line({ error: detail("operational_error", redacted(err), reason), event: "error" })
          return 1
        }
        return self.fail({ json: g.json, code: "operational_error", err, exit: 1, reason })
      }
      const data = result.success
      if (g.json && !ctx.streamingOK) self.writeEnvelope({ data: data ?? {}, ok: true })
      return command.exitCodeFor?.(data) ?? 0
    })
  }

  private printHelp(json: boolean, cmd: Command<R>, path: ReadonlyArray<string>): number {
    const text = this.help(cmd, path)
    if (json) this.writeEnvelope({ data: { help: text }, ok: true })
    else this.stdout.write(text + "\n")
    return 0
  }

  help(cmd: Command<R>, path: ReadonlyArray<string>): string {
    const sections: Array<string> = []
    if (path.length === 0) sections.push(`${this.summary} (${this.name} v${this.version})`)
    else if (cmd.summary) sections.push(cmd.summary)
    const usage = [this.name, ...path, "[OPTIONS]"]
    if (cmd.sub?.length) usage.push(cmd.sub.map((s) => s.name).join("|"))
    if (cmd.usage) usage.push(cmd.usage)
    sections.push(`USAGE ${usage.join(" ")}`)
    const options = [...GLOBAL_OPTIONS, ...(cmd.options ?? [])]
    sections.push("OPTIONS", table(options.map((o) => [optionLabel(o), o.help ?? ""])))
    if (cmd.sub?.length) {
      const hint = `Use ${[this.name, ...path].join(" ")} <command> --help for more information about a command.`
      sections.push("COMMANDS", table(cmd.sub.map((s) => [s.name, s.summary ?? ""])), hint)
    }
    if (cmd.examples?.length) sections.push("EXAMPLES", cmd.examples.map((e) => `  ${e}`).join("\n"))
    sections.push("License: AGPL-3.0-or-later · Source: https://github.com/timsexperiments/LocalBase")
    return sections.join("\n\n")
  }
}

const optionLabel = (o: Option): string =>
  (o.alias ? `-${o.alias}, ` : "") + "--" + o.name + (o.bool ? "" : `=${o.value || "<value>"}`)

const table = (rows: ReadonlyArray<readonly [string, string]>): string => {
  const width = Math.max(0, ...rows.map(([label]) => label.length))
  return rows.map(([label, text]) => `  ${label.padStart(width)}    ${text}`).join("\n")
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
