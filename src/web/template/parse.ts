// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The page template language. An action is `{{...}}`: a value, `if`/`else if`/`else`, `with`,
 * `range`, `define`, `block`, `template` or a comment. Anything else is a parse error.
 */
import { Data } from "effect"

export class TemplateError extends Data.TaggedError("TemplateError")<{ readonly message: string }> {}

export const templateError = (message: string): TemplateError => new TemplateError({ message })

export type Expr =
  | { readonly type: "literal"; readonly value: string | number | boolean }
  /** `.a.b` (no variable), `$x.a.b` */
  | { readonly type: "ref"; readonly variable: string | undefined; readonly path: ReadonlyArray<string> }
  | { readonly type: "function"; readonly name: string }
  /** `(f x).a` */
  | { readonly type: "group"; readonly args: ReadonlyArray<Expr>; readonly path: ReadonlyArray<string> }

/** A function call or one value, optionally declaring (`:=`) or assigning (`=`) variables. */
export interface Pipe {
  readonly variables: ReadonlyArray<string>
  readonly assign: boolean
  readonly args: ReadonlyArray<Expr>
}

export type Node =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "value"; readonly pipe: Pipe }
  | {
      readonly type: "if" | "with" | "range"
      readonly pipe: Pipe
      readonly body: ReadonlyArray<Node>
      readonly otherwise: ReadonlyArray<Node>
    }
  | { readonly type: "call"; readonly name: string; readonly arg: Pipe | undefined }

const TOKEN =
  /(\s+)|("(?:\\.|[^"\\\n])*")|(:=|=|,|\(|\))|(\$\w*(?:\.\w+)*)|((?:\.[A-Za-z_]\w*)+|\.)|(-?\d+(?:\.\d+)?)|([A-Za-z_]\w*)/y

interface Token {
  readonly kind: "space" | "string" | "punct" | "variable" | "field" | "number" | "word"
  readonly text: string
}

const KINDS = ["space", "string", "punct", "variable", "field", "number", "word"] as const

const tokenize = (source: string, fail: (message: string) => never): Array<Token> => {
  const out: Array<Token> = []
  TOKEN.lastIndex = 0
  while (TOKEN.lastIndex < source.length) {
    const at = TOKEN.lastIndex
    const match = TOKEN.exec(source)
    if (match === null) return fail(`unsupported syntax at ${JSON.stringify(source.slice(at, at + 20))}`)
    const group = match.findIndex((text, i) => i > 0 && text !== undefined)
    out.push({ kind: KINDS[group - 1] as Token["kind"], text: match[0] })
  }
  return out
}

const segments = (path: string): Array<string> => path.split(".").filter((part) => part !== "")

/** Reads the words of one action. */
class Words {
  private at = 0
  constructor(
    private readonly tokens: ReadonlyArray<Token>,
    readonly fail: (message: string) => never
  ) {}

  private skipSpace(): void {
    while (this.tokens[this.at]?.kind === "space") this.at++
  }

  peek(): Token | undefined {
    this.skipSpace()
    return this.tokens[this.at]
  }

  take(): Token {
    const token = this.peek() ?? this.fail("unexpected end of action")
    this.at++
    return token
  }

  accept(text: string): boolean {
    if (this.peek()?.text !== text) return false
    this.at++
    return true
  }

  string(): string {
    const token = this.take()
    if (token.kind !== "string") this.fail(`expected a quoted string, found ${token.text}`)
    return JSON.parse(token.text) as string
  }

  end(): void {
    const token = this.peek()
    if (token !== undefined) this.fail(`unexpected ${token.text}`)
  }

  private variables(): { variables: Array<string>; assign: boolean } {
    const start = this.at
    const variables: Array<string> = []
    while (this.peek()?.kind === "variable") {
      variables.push(this.take().text)
      if (!this.accept(",")) break
    }
    if (this.accept(":=")) return { variables, assign: false }
    if (this.accept("=")) return { variables, assign: true }
    this.at = start
    return { variables: [], assign: false }
  }

  private args(): Array<Expr> {
    const out: Array<Expr> = []
    while (this.peek() !== undefined && this.peek()?.text !== ")") out.push(this.operand())
    if (out.length === 0) this.fail("missing value")
    return out
  }

  private operand(): Expr {
    const token = this.take()
    switch (token.kind) {
      case "string":
        return { type: "literal", value: JSON.parse(token.text) as string }
      case "number":
        return { type: "literal", value: Number(token.text) }
      case "field":
        return { type: "ref", variable: undefined, path: segments(token.text) }
      case "variable": {
        const [variable, ...path] = token.text.split(".")
        return { type: "ref", variable: variable as string, path }
      }
      case "word":
        if (token.text === "true" || token.text === "false") return { type: "literal", value: token.text === "true" }
        return { type: "function", name: token.text }
    }
    if (token.text !== "(") return this.fail(`unexpected ${token.text}`)
    const args = this.args()
    if (!this.accept(")")) this.fail("unclosed (")
    // A field directly after ")" (no space) reads from the group's result.
    const next = this.tokens[this.at]
    if (next?.kind !== "field") return { type: "group", args, path: [] }
    this.at++
    return { type: "group", args, path: segments(next.text) }
  }

  pipe(): Pipe {
    const declared = this.variables()
    const args = this.args()
    this.end()
    return { ...declared, args }
  }
}

type Piece = { readonly text: string } | { readonly action: Words }

const pieces = (file: string, source: string): Array<Piece> => {
  const out: Array<Piece> = []
  const action = /\{\{(\/\*[\s\S]*?\*\/|(?:"(?:\\.|[^"\\\n])*"|[^"}]|\}(?!\}))*)\}\}/g
  let at = 0
  const text = (end: number) => {
    const chunk = source.slice(at, end)
    if (chunk.includes("{{")) throw templateError(`${file}: unclosed or unsupported action`)
    if (chunk !== "") out.push({ text: chunk })
  }
  for (const match of source.matchAll(action)) {
    text(match.index)
    at = match.index + match[0].length
    const body = match[1] as string
    if (body.startsWith("/*")) continue
    const line = source.slice(0, match.index).split("\n").length
    const fail = (message: string): never => {
      throw templateError(`${file}:${line}: ${message}`)
    }
    out.push({ action: new Words(tokenize(body, fail), fail) })
  }
  text(source.length)
  return out
}

/** The named templates of one file: its top level under the file's name, then each define and block. */
export const parse = (file: string, source: string): Map<string, ReadonlyArray<Node>> => {
  const input = pieces(file, source)
  const trees = new Map<string, ReadonlyArray<Node>>()
  let at = 0

  /** Nodes up to `{{end}}` or `{{else}}`; `end` is what closed them, undefined at the end of the file. */
  const list = (): { nodes: Array<Node>; end: Words | undefined; isElse: boolean } => {
    const nodes: Array<Node> = []
    while (at < input.length) {
      const piece = input[at++] as Piece
      if ("text" in piece) {
        nodes.push({ type: "text", text: piece.text })
        continue
      }
      const words = piece.action
      if (words.accept("end")) return { nodes, end: words, isElse: false }
      if (words.accept("else")) return { nodes, end: words, isElse: true }
      const node = statement(words)
      if (node !== undefined) nodes.push(node)
    }
    return { nodes, end: undefined, isElse: false }
  }

  const closed = (words: Words): Array<Node> => {
    const { nodes, end, isElse } = list()
    if (end === undefined) return words.fail("missing {{end}}")
    if (isElse) return end.fail("unexpected {{else}}")
    end.end()
    return nodes
  }

  const branch = (type: "if" | "with" | "range", words: Words): Node => {
    const pipe = words.pipe()
    const body = list()
    if (body.end === undefined) return words.fail("missing {{end}}")
    let otherwise: Array<Node> = []
    if (body.isElse && body.end.accept("if")) otherwise = [branch("if", body.end)]
    else {
      body.end.end()
      if (body.isElse) otherwise = closed(body.end)
    }
    return { type, pipe, body: body.nodes, otherwise }
  }

  const statement = (words: Words): Node | undefined => {
    for (const type of ["if", "with", "range"] as const) if (words.accept(type)) return branch(type, words)
    if (words.accept("define")) {
      const name = words.string()
      words.end()
      trees.set(name, closed(words))
      return undefined
    }
    if (words.accept("block")) {
      const name = words.string()
      const arg = words.pipe()
      trees.set(name, closed(words))
      return { type: "call", name, arg }
    }
    if (words.accept("template")) {
      const name = words.string()
      return { type: "call", name, arg: words.peek() === undefined ? undefined : words.pipe() }
    }
    return { type: "value", pipe: words.pipe() }
  }

  const root = list()
  if (root.end !== undefined) root.end.fail("unexpected {{end}} or {{else}}")
  trees.set(file, root.nodes)
  return trees
}
