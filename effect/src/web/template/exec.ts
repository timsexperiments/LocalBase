// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Go's text/template execution and builtins (exec.go, funcs.go), over JavaScript values: fields are
 * properties, a property that is a function is a method (called with the action's arguments), a
 * Map is a Go map. {@link Templates} is an html/template set: its templates are escaped before
 * their first run, as html/template does.
 */
import { escaperFuncs } from "./escapers.ts"
import { makeEscaper } from "./escape.ts"
import { parse, type ListNode, type Node, type PipeNode } from "./parse.ts"
import { Content, Float, formatV, sprint, sprintf, sprintln, truth } from "./values.ts"

export type TemplateFunc = (...args: ReadonlyArray<never>) => unknown

// A function is called with whatever the template passes it, as Go's reflection call does.
const invoke = (f: TemplateFunc, args: ReadonlyArray<unknown>): unknown =>
  (f as (...a: ReadonlyArray<unknown>) => unknown)(...args)

/** A template that failed while running (Go's ExecError). */
export class ExecError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ExecError"
  }
}

const MISSING = Symbol("missing")
class BreakSignal {}
class ContinueSignal {}
const MAX_EXEC_DEPTH = 100000

const fail = (msg: string): never => {
  throw new ExecError(msg)
}

const unwrap = (v: unknown): unknown => (v instanceof Content ? v.value : v instanceof Float ? v.value : v)

const basicEq = (a0: unknown, b0: unknown): boolean => {
  const a = unwrap(a0)
  const b = unwrap(b0)
  if ((a === undefined || a === null) && (b === undefined || b === null)) return true
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) return a === b
  if (
    typeof a !== typeof b &&
    !(typeof a === "number" && typeof b === "bigint") &&
    !(typeof a === "bigint" && typeof b === "number")
  ) {
    if (a === undefined || a === null || b === undefined || b === null) return false
    return fail(`error calling eq: incompatible types for comparison`)
  }
  // eslint-disable-next-line eqeqeq
  return a == b
}

const lessThan = (a0: unknown, b0: unknown): boolean => {
  const a = unwrap(a0)
  const b = unwrap(b0)
  if (typeof a === "number" && typeof b === "number") return a < b
  if (typeof a === "string" && typeof b === "string") return a < b
  if (typeof a === "bigint" || typeof b === "bigint") return BigInt(a as number) < BigInt(b as number)
  return fail(`error calling lt: incompatible types for comparison`)
}

const utf8 = new TextEncoder()

const lengthOf = (v0: unknown): number => {
  const v = unwrap(v0)
  if (typeof v === "string") return utf8.encode(v).length
  if (Array.isArray(v) || v instanceof Uint8Array) return v.length
  if (v instanceof Map || v instanceof Set) return v.size
  if (typeof v === "object" && v !== null) return Object.keys(v).length
  // A view leaves a nil slice or map out (undefined), and len of one is 0.
  if (v === undefined || v === null) return 0
  return fail(`error calling len: len of type ${typeof v}`)
}

const indexOf = (item: unknown, ...indexes: Array<unknown>): unknown => {
  let v = item
  for (const ix0 of indexes) {
    const ix = unwrap(ix0)
    if (v === undefined || v === null) return fail("error calling index: index of untyped nil")
    if (Array.isArray(v) || v instanceof Uint8Array || typeof v === "string") {
      const n = Number(ix)
      if (!Number.isInteger(n)) fail(`error calling index: cannot index slice/array with type ${typeof ix}`)
      if (n < 0 || n >= v.length) fail(`error calling index: index out of range: ${n}`)
      v = typeof v === "string" ? (utf8.encode(v)[n] as number) : v[n]
    } else if (v instanceof Map) v = v.get(ix)
    else if (typeof v === "object") v = (v as Record<string, unknown>)[String(ix)]
    else fail(`error calling index: can't index item of type ${typeof v}`)
  }
  return v
}

const sliceOf = (item: unknown, ...indexes: Array<unknown>): unknown => {
  const u = unwrap(item)
  if (typeof u !== "string" && !Array.isArray(u)) return fail("error calling slice: can't slice item")
  // Go slices a string's bytes.
  const v = typeof u === "string" ? utf8.encode(u) : u
  const n = v.length
  const i = indexes[0] === undefined ? 0 : Number(unwrap(indexes[0]))
  const j = indexes[1] === undefined ? n : Number(unwrap(indexes[1]))
  if (i < 0 || j < i || j > n) fail(`error calling slice: index out of range: ${j > n ? j : i}`)
  return v instanceof Uint8Array ? new TextDecoder().decode(v.slice(i, j)) : v.slice(i, j)
}

const htmlEscapeString = (s: string): string =>
  s.replace(/[\0"'&<>]/g, (c) =>
    c === "\0" ? "�" : c === '"' ? "&#34;" : c === "'" ? "&#39;" : c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"
  )

const queryEscape = (s: string): string => {
  let out = ""
  for (const b of utf8.encode(s)) {
    const c = String.fromCharCode(b)
    if (/[A-Za-z0-9\-_.~]/.test(c)) out += c
    else if (c === " ") out += "+"
    else out += "%" + b.toString(16).toUpperCase().padStart(2, "0")
  }
  return out
}

const jsEscapeString = (s: string): string => {
  let out = ""
  for (const ch of s) {
    const r = ch.codePointAt(0) as number
    if (ch === "\\") out += "\\\\"
    else if (ch === "'") out += "\\'"
    else if (ch === '"') out += '\\"'
    else if (ch === "<") out += "\\u003C"
    else if (ch === ">") out += "\\u003E"
    else if (ch === "&") out += "\\u0026"
    else if (ch === "=") out += "\\u003D"
    else if (ch === "\n") out += "\\n"
    else if (ch === "\r") out += "\\r"
    else if (ch === "\t") out += "\\t"
    else if (r < 0x20) out += "\\u" + r.toString(16).toUpperCase().padStart(4, "0")
    else out += ch
  }
  return out
}

const evalArgs = (args: ReadonlyArray<unknown>): string =>
  args.length === 1 && typeof args[0] === "string" ? args[0] : sprint(args)

const builtins: Record<string, TemplateFunc> = {
  not: (a: unknown) => !truth(a),
  len: lengthOf,
  index: indexOf,
  slice: sliceOf,
  print: (...a: Array<unknown>) => sprint(a),
  printf: (f: unknown, ...a: Array<unknown>) => sprintf(String(unwrap(f)), a),
  println: (...a: Array<unknown>) => sprintln(a),
  eq: (a: unknown, ...bs: Array<unknown>) => {
    if (bs.length === 0) fail("error calling eq: missing argument for comparison")
    return bs.some((b) => basicEq(a, b))
  },
  ne: (a: unknown, b: unknown) => !basicEq(a, b),
  lt: (a: unknown, b: unknown) => lessThan(a, b),
  le: (a: unknown, b: unknown) => lessThan(a, b) || basicEq(a, b),
  gt: (a: unknown, b: unknown) => !lessThan(a, b) && !basicEq(a, b),
  ge: (a: unknown, b: unknown) => !lessThan(a, b),
  html: (...a: Array<unknown>) => htmlEscapeString(evalArgs(a)),
  js: (...a: Array<unknown>) => jsEscapeString(evalArgs(a)),
  urlquery: (...a: Array<unknown>) => queryEscape(evalArgs(a)),
  call: (fn: unknown, ...a: Array<unknown>) => {
    if (typeof fn !== "function") return fail("error calling call: non-function")
    return invoke(fn as TemplateFunc, a)
  },
  ...escaperFuncs
}

interface Variable {
  readonly name: string
  value: unknown
}

class State {
  vars: Array<Variable>
  constructor(
    readonly set: Templates,
    readonly name: string,
    dot: unknown,
    readonly depth: number,
    readonly out: Array<string>
  ) {
    this.vars = [{ name: "$", value: dot }]
  }

  mark(): number {
    return this.vars.length
  }
  pop(mark: number): void {
    this.vars.length = mark
  }
  push(name: string, value: unknown): void {
    this.vars.push({ name, value })
  }
  setVar(name: string, value: unknown): void {
    for (let i = this.vars.length - 1; i >= 0; i--) {
      const v = this.vars[i] as Variable
      if (v.name === name) {
        v.value = value
        return
      }
    }
    fail(`undefined variable: ${name}`)
  }
  setTopVar(n: number, value: unknown): void {
    ;(this.vars[this.vars.length - n] as Variable).value = value
  }
  varValue(name: string): unknown {
    for (let i = this.vars.length - 1; i >= 0; i--) {
      const v = this.vars[i] as Variable
      if (v.name === name) return v.value
    }
    return fail(`undefined variable: ${name}`)
  }

  walk(dot: unknown, node: Node): void {
    switch (node.type) {
      case "action": {
        const val = this.evalPipeline(dot, node.pipe)
        if (node.pipe.decl.length === 0)
          this.out.push(val === undefined || val === MISSING ? "<no value>" : formatV(val))
        return
      }
      case "break":
        throw new BreakSignal()
      case "continue":
        throw new ContinueSignal()
      case "comment":
        return
      case "if":
      case "with": {
        const mark = this.mark()
        try {
          const val = this.evalPipeline(dot, node.pipe)
          if (truth(val)) this.walkList(node.type === "with" ? val : dot, node.list)
          else if (node.elseList !== undefined) this.walkList(dot, node.elseList)
        } finally {
          this.pop(mark)
        }
        return
      }
      case "list":
        this.walkList(dot, node)
        return
      case "range":
        this.walkRange(dot, node)
        return
      case "template": {
        const t = this.set.trees.get(node.name)
        if (t === undefined) fail(`template: no such template "${node.name}"`)
        const newDot = node.pipe === undefined ? undefined : this.evalPipeline(dot, node.pipe)
        if (this.depth >= MAX_EXEC_DEPTH) fail("exceeded maximum template depth")
        const s = new State(this.set, node.name, newDot, this.depth + 1, this.out)
        s.walkList(newDot, t as ListNode)
        return
      }
      case "text":
        this.out.push(node.text)
        return
      default:
        fail(`unknown node: ${node.type}`)
    }
  }

  walkList(dot: unknown, list: ListNode): void {
    for (const n of list.nodes) this.walk(dot, n)
  }

  walkRange(dot: unknown, r: Node & { type: "range" }): void {
    const outer = this.mark()
    try {
      const val = unwrap(this.evalPipeline(dot, r.pipe))
      const mark = this.mark()
      const one = (index: unknown, elem: unknown): boolean => {
        if (r.pipe.decl.length > 0) {
          if (r.pipe.isAssign) {
            if (r.pipe.decl.length > 1) this.setVar(r.pipe.decl[0]?.ident[0] as string, index)
            else this.setVar(r.pipe.decl[0]?.ident[0] as string, elem)
          } else this.setTopVar(1, elem)
        }
        if (r.pipe.decl.length > 1) {
          if (r.pipe.isAssign) this.setVar(r.pipe.decl[1]?.ident[0] as string, elem)
          else this.setTopVar(2, index)
        }
        try {
          this.walkList(elem, r.list)
        } catch (e) {
          if (e instanceof BreakSignal) return false
          if (!(e instanceof ContinueSignal)) throw e
        } finally {
          this.pop(mark)
        }
        return true
      }
      let ran = false
      if (Array.isArray(val) || val instanceof Uint8Array) {
        for (let i = 0; i < val.length; i++) {
          ran = true
          if (!one(i, val[i])) break
        }
      } else if (typeof val === "number") {
        for (let i = 0; i < val; i++) {
          ran = true
          if (!one(i, i)) break
        }
      } else if (val instanceof Map) {
        const keys = [...val.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        for (const k of keys) {
          ran = true
          if (!one(k, val.get(k))) break
        }
      } else if (typeof val === "object" && val !== null) {
        const o = val as Record<string, unknown>
        for (const k of Object.keys(o).sort()) {
          ran = true
          if (!one(k, o[k])) break
        }
      } else if (val !== undefined && val !== null) {
        fail(`range can't iterate over ${formatV(val)}`)
      }
      if (!ran && r.elseList !== undefined) this.walkList(dot, r.elseList)
    } finally {
      this.pop(outer)
    }
  }

  evalPipeline(dot: unknown, pipe: PipeNode): unknown {
    let value: unknown = MISSING
    for (const cmd of pipe.cmds) {
      value = this.evalCommand(dot, cmd.args, value)
    }
    for (const v of pipe.decl) {
      if (pipe.isAssign) this.setVar(v.ident[0] as string, value)
      else this.push(v.ident[0] as string, value)
    }
    return value === MISSING ? undefined : value
  }

  evalCommand(dot: unknown, args: ReadonlyArray<Node>, final: unknown): unknown {
    const first = args[0] as Node
    switch (first.type) {
      case "field":
        return this.evalFieldChain(dot, dot, first.ident, args, final)
      case "chain": {
        const recv = this.evalArg(dot, first.node)
        return this.evalFieldChain(dot, recv, first.field, args, final)
      }
      case "identifier":
        return this.evalFunction(dot, first.ident, args, final)
      case "pipe":
        if (args.length > 1 || final !== MISSING) fail("can't give argument to non-function")
        return this.evalPipeline(dot, first)
      case "variable": {
        const v = this.varValue(first.ident[0] as string)
        if (first.ident.length === 1) {
          if (args.length > 1 || final !== MISSING) fail(`can't give argument to non-function ${first.ident[0]}`)
          return v
        }
        return this.evalFieldChain(dot, v, first.ident.slice(1), args, final)
      }
    }
    if (args.length > 1 || final !== MISSING) fail(`can't give argument to non-function`)
    switch (first.type) {
      case "bool":
        return first.value
      case "dot":
        return dot
      case "nil":
        return fail("nil is not a command")
      case "number":
        return first.value
      case "string":
        return first.text
    }
    return fail(`can't evaluate command ${first.type}`)
  }

  evalFieldChain(
    dot: unknown,
    receiver0: unknown,
    idents: ReadonlyArray<string>,
    args: ReadonlyArray<Node>,
    final: unknown
  ): unknown {
    let receiver = receiver0
    const n = idents.length
    for (let i = 0; i < n - 1; i++) receiver = this.evalField(dot, idents[i] as string, [], MISSING, receiver)
    return this.evalField(dot, idents[n - 1] as string, args, final, receiver)
  }

  evalField(dot: unknown, fieldName: string, args: ReadonlyArray<Node>, final: unknown, receiver: unknown): unknown {
    const hasArgs = args.length > 1 || final !== MISSING
    if (receiver === undefined || receiver === null) {
      if (hasArgs) fail(`nil pointer evaluating ${fieldName}`)
      return undefined
    }
    let value: unknown
    if (receiver instanceof Map) value = receiver.get(fieldName)
    else if (typeof receiver === "object" || typeof receiver === "function") {
      value = (receiver as Record<string, unknown>)[fieldName]
      if (typeof value === "function") {
        const argv = args.slice(1).map((a) => this.evalArg(dot, a))
        if (final !== MISSING) argv.push(final)
        return (value as (...a: ReadonlyArray<unknown>) => unknown).apply(receiver, argv)
      }
    } else return fail(`can't evaluate field ${fieldName} in type ${typeof receiver}`)
    if (hasArgs) fail(`${fieldName} has arguments but cannot be invoked as function`)
    return value
  }

  evalFunction(dot: unknown, name: string, args: ReadonlyArray<Node>, final: unknown): unknown {
    if (name === "and" || name === "or") {
      const nodes = args.slice(1)
      if (nodes.length === 0 && final === MISSING) fail(`wrong number of args for ${name}: want at least 1 got 0`)
      let v: unknown
      for (const a of nodes) {
        v = this.evalArg(dot, a)
        if (truth(v) === (name === "or")) return v
      }
      if (final !== MISSING) v = final
      return v
    }
    const fn = this.set.funcs[name] ?? builtins[name]
    if (fn === undefined) return fail(`function "${name}" not defined`)
    const argv = args.slice(1).map((a) => this.evalArg(dot, a))
    if (final !== MISSING) argv.push(final)
    return invoke(fn, argv)
  }

  evalArg(dot: unknown, n: Node): unknown {
    switch (n.type) {
      case "dot":
        return dot
      case "nil":
        return undefined
      case "field":
        return this.evalFieldChain(dot, dot, n.ident, [n], MISSING)
      case "variable": {
        const v = this.varValue(n.ident[0] as string)
        return n.ident.length === 1 ? v : this.evalFieldChain(dot, v, n.ident.slice(1), [n], MISSING)
      }
      case "pipe":
        return this.evalPipeline(dot, n)
      case "identifier":
        return this.evalFunction(dot, n.ident, [n], MISSING)
      case "chain":
        return this.evalFieldChain(dot, this.evalArg(dot, n.node), n.field, [n], MISSING)
      case "bool":
        return n.value
      case "number":
        return n.value
      case "string":
        return n.text
    }
    return fail(`can't handle ${n.type} as an argument`)
  }
}

/** One source file of a set: its name (Go uses the base name) and text. */
export interface Source {
  readonly name: string
  readonly text: string
}

/**
 * An html/template set: the templates of some files, with their functions. Templates defined
 * later replace earlier ones of the same name, unless the later one is empty (Go's associate).
 */
export class Templates {
  readonly trees = new Map<string, ListNode>()
  private readonly escape: (name: string) => string | undefined

  constructor(
    sources: ReadonlyArray<Source>,
    readonly funcs: Record<string, TemplateFunc> = {}
  ) {
    for (const src of sources) {
      for (const [name, tree] of parse(src.name, src.text)) {
        const old = this.trees.get(name)
        if (old !== undefined && isEmpty(tree) && !isEmpty(old)) continue
        this.trees.set(name, tree)
      }
    }
    this.escape = makeEscaper(this)
  }

  lookup(name: string): boolean {
    return this.trees.has(name)
  }

  /** Runs the named template: its output, or why it failed (the escaper's error or the run's). */
  execute(
    name: string,
    data: unknown
  ): { readonly ok: true; readonly out: string } | { readonly ok: false; readonly error: string } {
    const escErr = this.escape(name)
    if (escErr !== undefined) return { ok: false, error: escErr }
    const out: Array<string> = []
    try {
      new State(this, name, data, 0, out).walkList(data, this.trees.get(name) as ListNode)
    } catch (e) {
      if (e instanceof ExecError) return { ok: false, error: `template: ${name}: ${e.message}` }
      if (e instanceof Error) return { ok: false, error: `template: ${name}: ${e.message}` }
      return { ok: false, error: `template: ${name}: ${String(e)}` }
    }
    return { ok: true, out: out.join("") }
  }
}

const isEmpty = (n: ListNode): boolean =>
  n.nodes.every((x) => x.type === "comment" || (x.type === "text" && x.text.trim() === ""))
