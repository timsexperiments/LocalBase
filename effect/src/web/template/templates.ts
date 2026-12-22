// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The page template engine: a set of template files and the functions they may call. A field that is
 * a function is called with the arguments written after it. Missing values print as nothing.
 */
import { Result } from "effect"
import { compiler, type Compiled } from "./escape.ts"
import { parse, templateError, TemplateError, type Expr, type Node, type Pipe } from "./parse.ts"

export { TrustedScript } from "./escape.ts"
export { TemplateError } from "./parse.ts"

export type TemplateFunc = (...args: ReadonlyArray<never>) => unknown

type Call = (...args: ReadonlyArray<unknown>) => unknown

const truthy = (v: unknown): boolean => (Array.isArray(v) ? v.length > 0 : Boolean(v))

const length = (v: unknown): number => {
  if (v === undefined || v === null) return 0
  if (typeof v === "string" || Array.isArray(v)) return v.length
  throw templateError(`len of ${typeof v}`)
}

const index = (item: unknown, ...keys: ReadonlyArray<unknown>): unknown =>
  keys.reduce((v, key) => {
    if (typeof v !== "object" || v === null) throw templateError("index of a value that has no entries")
    if (Array.isArray(v) && !(Number(key) >= 0 && Number(key) < v.length)) {
      throw templateError(`index out of range: ${String(key)}`)
    }
    return (v as Record<string, unknown>)[String(key)]
  }, item)

const number = (v: unknown): number => {
  if (typeof v === "number") return v
  throw templateError(`comparing ${typeof v} as a number`)
}

/** `%s`, `%.Ns` and `%.Nf`. */
const printf = (format: string, ...args: ReadonlyArray<unknown>): string => {
  let next = 0
  return format.replace(/%(?:\.(\d+))?([a-z])/g, (_, precision: string | undefined, verb: string) => {
    const arg = args[next++]
    if (verb === "f") return number(arg).toFixed(Number(precision ?? 6))
    if (verb !== "s") throw templateError(`printf does not support %${verb}`)
    return precision === undefined ? String(arg) : String(arg).slice(0, Number(precision))
  })
}

const BUILTINS: Readonly<Record<string, Call>> = {
  not: (v) => !truthy(v),
  eq: (a, ...others) => others.some((b) => (a ?? undefined) === (b ?? undefined)),
  ne: (a, b) => (a ?? undefined) !== (b ?? undefined),
  gt: (a, b) => number(a) > number(b),
  ge: (a, b) => number(a) >= number(b),
  len: length,
  index,
  slice: (s, from, to) => String(s ?? "").slice(number(from), number(to)),
  printf: (format, ...args) => printf(String(format), ...args)
}

interface Variable {
  readonly name: string
  value: unknown
}

/** One template's run: its variables, innermost last. */
class Frame {
  private readonly variables: Array<Variable>
  constructor(
    private readonly funcs: Readonly<Record<string, TemplateFunc>>,
    private readonly out: Array<string>,
    dot: unknown
  ) {
    this.variables = [{ name: "$", value: dot }]
  }

  private variable(name: string): Variable {
    const found = this.variables.findLast((v) => v.name === name)
    if (found === undefined) throw templateError(`undefined variable ${name}`)
    return found
  }

  private field(receiver: unknown, name: string, args: ReadonlyArray<unknown>): unknown {
    if (receiver === undefined || receiver === null) return undefined
    if (typeof receiver !== "object") throw templateError(`no field ${name} on ${typeof receiver}`)
    const value = (receiver as Record<string, unknown>)[name]
    if (typeof value === "function") return (value as Call).apply(receiver, [...args])
    if (args.length > 0) throw templateError(`${name} takes no arguments`)
    return value
  }

  private path(start: unknown, path: ReadonlyArray<string>, args: ReadonlyArray<unknown>): unknown {
    return path.reduce((v, name, i) => this.field(v, name, i === path.length - 1 ? args : []), start)
  }

  private function(dot: unknown, name: string, args: ReadonlyArray<Expr>): unknown {
    if (name === "and" || name === "or") {
      let value: unknown
      for (const arg of args) {
        value = this.value(dot, arg)
        if (truthy(value) === (name === "or")) break
      }
      return value
    }
    const call = (this.funcs[name] ?? BUILTINS[name]) as Call | undefined
    if (call === undefined) throw templateError(`function "${name}" is not defined`)
    return call(...args.map((arg) => this.value(dot, arg)))
  }

  /** An expression, called with `args` when it names a function or method. */
  private value(dot: unknown, expr: Expr, args: ReadonlyArray<Expr> = []): unknown {
    switch (expr.type) {
      case "function":
        return this.function(dot, expr.name, args)
      case "ref": {
        const start = expr.variable === undefined ? dot : this.variable(expr.variable).value
        const values = args.map((arg) => this.value(dot, arg))
        return this.path(start, expr.path, values)
      }
      case "group":
        return this.path(this.command(dot, expr.args), expr.path, [])
      case "literal":
        return expr.value
    }
  }

  private command(dot: unknown, [head, ...args]: ReadonlyArray<Expr>): unknown {
    return this.value(dot, head as Expr, args)
  }

  private pipe(dot: unknown, pipe: Pipe): unknown {
    const value = this.command(dot, pipe.args)
    for (const name of pipe.variables) {
      if (pipe.assign) this.variable(name).value = value
      else this.variables.push({ name, value })
    }
    return value
  }

  run(dot: unknown, nodes: ReadonlyArray<Compiled>): void {
    for (const node of nodes) {
      if (typeof node === "string") {
        this.out.push(node)
        continue
      }
      switch (node.type) {
        case "value": {
          const value = this.pipe(dot, node.pipe)
          if (node.pipe.variables.length === 0) this.out.push(node.escape(value))
          break
        }
        case "call": {
          const arg = node.arg === undefined ? undefined : this.pipe(dot, node.arg)
          new Frame(this.funcs, this.out, arg).run(arg, node.body)
          break
        }
        default: {
          const mark = this.variables.length
          if (node.type === "range") this.range(dot, node)
          else {
            const value = this.pipe(dot, node.pipe)
            if (truthy(value)) this.run(node.type === "with" ? value : dot, node.body)
            else this.run(dot, node.otherwise)
          }
          this.variables.length = mark
        }
      }
    }
  }

  /** `range $v := list` binds the element; `range $i, $v := list` the index too. */
  private range(dot: unknown, node: Extract<Compiled, { otherwise: unknown }>): void {
    const items = this.command(dot, node.pipe.args)
    if (items !== undefined && items !== null && !Array.isArray(items)) throw templateError("range needs a list")
    if (items === undefined || items === null || items.length === 0) {
      this.run(dot, node.otherwise)
      return
    }
    const mark = this.variables.length
    const names = node.pipe.variables
    items.forEach((item: unknown, i: number) => {
      this.variables.length = mark
      if (names.length === 2) this.variables.push({ name: names[0] as string, value: i })
      if (names.length > 0) this.variables.push({ name: names.at(-1) as string, value: item })
      this.run(item, node.body)
    })
  }
}

export interface Source {
  readonly name: string
  readonly text: string
}

/** The templates of some files. A later file's define replaces an earlier one, such as a block. */
export class Templates {
  private readonly trees = new Map<string, ReadonlyArray<Node>>()
  private readonly compiled = new Map<string, ReadonlyArray<Compiled>>()
  private compile: ((name: string) => ReadonlyArray<Compiled>) | undefined

  constructor(
    private readonly sources: ReadonlyArray<Source>,
    private readonly funcs: Readonly<Record<string, TemplateFunc>> = {}
  ) {}

  private load(): (name: string) => ReadonlyArray<Compiled> {
    if (this.compile === undefined) {
      for (const source of this.sources) {
        for (const [name, tree] of parse(source.name, source.text)) this.trees.set(name, tree)
      }
      this.compile = compiler(this.trees)
    }
    return this.compile
  }

  has(name: string): boolean {
    this.load()
    return this.trees.has(name)
  }

  /** Parses and escapes `name` without running it. */
  check(name: string): Result.Result<ReadonlyArray<Compiled>, TemplateError> {
    return Result.try({
      try: () => {
        const cached = this.compiled.get(name)
        if (cached !== undefined) return cached
        const nodes = this.load()(name)
        this.compiled.set(name, nodes)
        return nodes
      },
      catch: (cause) => (cause instanceof TemplateError ? cause : templateError(`${name}: ${String(cause)}`))
    })
  }

  render(name: string, data: unknown): Result.Result<string, TemplateError> {
    return Result.flatMap(this.check(name), (nodes) =>
      Result.try({
        try: () => {
          const out: Array<string> = []
          new Frame(this.funcs, out, data).run(data, nodes)
          return out.join("")
        },
        catch: (cause) => templateError(`${name}: ${cause instanceof Error ? cause.message : String(cause)}`)
      })
    )
  }
}
