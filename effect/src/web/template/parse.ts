// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Go's text/template/parse: the lexer, the node tree and the parser, for the template language the
 * web UI's pages are written in. Templates are trusted files from this repository, so a malformed one
 * is a bug: parsing fails with a {@link TemplateParseError} naming the file and line.
 */

// ---- nodes

export type Node =
  | ListNode
  | TextNode
  | ActionNode
  | CommentNode
  | IfNode
  | RangeNode
  | WithNode
  | TemplateNode
  | BreakNode
  | ContinueNode
  | PipeNode
  | CommandNode
  | IdentifierNode
  | FieldNode
  | VariableNode
  | ChainNode
  | DotNode
  | NilNode
  | BoolNode
  | NumberNode
  | StringNode

export interface ListNode {
  readonly type: "list"
  nodes: Array<Node>
}
export interface TextNode {
  readonly type: "text"
  text: string
}
export interface CommentNode {
  readonly type: "comment"
}
export interface ActionNode {
  readonly type: "action"
  readonly line: number
  pipe: PipeNode
}
export interface PipeNode {
  readonly type: "pipe"
  readonly line: number
  isAssign: boolean
  decl: Array<VariableNode>
  cmds: Array<CommandNode>
}
export interface CommandNode {
  readonly type: "command"
  args: Array<Node>
}
export interface IdentifierNode {
  readonly type: "identifier"
  readonly ident: string
}
export interface FieldNode {
  readonly type: "field"
  readonly ident: ReadonlyArray<string>
}
export interface VariableNode {
  readonly type: "variable"
  readonly ident: ReadonlyArray<string>
}
export interface ChainNode {
  readonly type: "chain"
  readonly node: Node
  readonly field: ReadonlyArray<string>
}
export interface DotNode {
  readonly type: "dot"
}
export interface NilNode {
  readonly type: "nil"
}
export interface BoolNode {
  readonly type: "bool"
  readonly value: boolean
}
export interface NumberNode {
  readonly type: "number"
  readonly value: number
  readonly text: string
}
export interface StringNode {
  readonly type: "string"
  readonly text: string
}
export interface BranchNode {
  readonly line: number
  pipe: PipeNode
  list: ListNode
  elseList: ListNode | undefined
}
export interface IfNode extends BranchNode {
  readonly type: "if"
}
export interface RangeNode extends BranchNode {
  readonly type: "range"
}
export interface WithNode extends BranchNode {
  readonly type: "with"
}
export interface TemplateNode {
  readonly type: "template"
  readonly line: number
  name: string
  pipe: PipeNode | undefined
}
export interface BreakNode {
  readonly type: "break"
  readonly line: number
}
export interface ContinueNode {
  readonly type: "continue"
  readonly line: number
}

/** A deep copy, as Go's Node.Copy: the escaper edits copies for each context a template runs in. */
export const copyNode = <N extends Node>(n: N): N => {
  const c = (x: Node): Node => {
    switch (x.type) {
      case "list":
        return { type: "list", nodes: x.nodes.map(c) }
      case "text":
        return { type: "text", text: x.text }
      case "action":
        return { type: "action", line: x.line, pipe: c(x.pipe) as PipeNode }
      case "pipe":
        return {
          type: "pipe",
          line: x.line,
          isAssign: x.isAssign,
          decl: x.decl.map((d) => c(d) as VariableNode),
          cmds: x.cmds.map((d) => c(d) as CommandNode)
        }
      case "command":
        return { type: "command", args: x.args.map(c) }
      case "if":
      case "range":
      case "with":
        return {
          type: x.type,
          line: x.line,
          pipe: c(x.pipe) as PipeNode,
          list: c(x.list) as ListNode,
          elseList: x.elseList === undefined ? undefined : (c(x.elseList) as ListNode)
        }
      case "template":
        return {
          type: "template",
          line: x.line,
          name: x.name,
          pipe: x.pipe === undefined ? undefined : (c(x.pipe) as PipeNode)
        }
      case "chain":
        return { type: "chain", node: c(x.node), field: [...x.field] }
      default:
        return { ...x }
    }
  }
  // The copy has the same type as its source.
  return c(n) as N
}

/** Go's IsEmptyTree: only whitespace text and comments. */
export const isEmptyTree = (n: Node | undefined): boolean => {
  if (n === undefined) return true
  switch (n.type) {
    case "list":
      return n.nodes.every(isEmptyTree)
    case "text":
      return n.text.trim() === ""
    case "comment":
      return true
    default:
      return false
  }
}

export class TemplateParseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TemplateParseError"
  }
}

// ---- lexer

type ItemType =
  | "text"
  | "left"
  | "right"
  | "comment"
  | "space"
  | "identifier"
  | "keyword"
  | "field"
  | "variable"
  | "dot"
  | "string"
  | "rawString"
  | "char"
  | "number"
  | "bool"
  | "nil"
  | "pipe"
  | "declare"
  | "assign"
  | "leftParen"
  | "rightParen"
  | "comma"
  | "eof"

interface Item {
  readonly type: ItemType
  readonly val: string
  readonly line: number
}

const KEYWORDS = new Set([
  "block",
  "break",
  "continue",
  "define",
  "else",
  "end",
  "if",
  "range",
  "nil",
  "template",
  "with"
])
const isSpaceChar = (c: string) => c === " " || c === "\t" || c === "\r" || c === "\n"
const isAlnum = (c: string) => /[\p{L}\p{Nd}_]/u.test(c)

const lex = (name: string, input: string): Array<Item> => {
  const items: Array<Item> = []
  let pos = 0
  let line = 1
  const fail = (msg: string): never => {
    throw new TemplateParseError(`template: ${name}:${line}: ${msg}`)
  }
  const emit = (type: ItemType, val: string) => {
    items.push({ type, val, line })
    for (const ch of val) if (ch === "\n") line++
  }
  while (pos < input.length) {
    const at = input.indexOf("{{", pos)
    if (at < 0) {
      emit("text", input.slice(pos))
      pos = input.length
      break
    }
    let text = input.slice(pos, at)
    let p = at + 2
    const trimLeft = input[p] === "-" && isSpaceChar(input[p + 1] ?? "")
    if (trimLeft) {
      const trimmed = text.replace(/[ \t\r\n]+$/, "")
      // The trimmed whitespace still counts towards line numbers.
      for (const ch of text.slice(trimmed.length)) if (ch === "\n") line++
      text = trimmed
      p += 2
    }
    if (text !== "") emit("text", text)
    // A comment: {{/* ... */}}.
    if (input.startsWith("/*", p)) {
      const end = input.indexOf("*/", p + 2)
      if (end < 0) fail("unclosed comment")
      let q = end + 2
      let trimRight = false
      if (input[q] === " " && input[q + 1] === "-" && input.startsWith("}}", q + 2)) {
        trimRight = true
        q += 2
      } else if (isSpaceChar(input[q] ?? "") && input[q + 1] === "-" && input.startsWith("}}", q + 2)) {
        trimRight = true
        q += 2
      }
      if (!input.startsWith("}}", q)) fail("comment ends before closing delimiter")
      for (const ch of input.slice(p, q)) if (ch === "\n") line++
      pos = q + 2
      if (trimRight) {
        const m = /^[ \t\r\n]*/.exec(input.slice(pos))
        if (m !== null) {
          for (const ch of m[0]) if (ch === "\n") line++
          pos += m[0].length
        }
      }
      continue
    }
    emit("left", "{{")
    // Inside the action.
    let parenDepth = 0
    for (;;) {
      // The right delimiter, possibly with a trim marker.
      if (isSpaceChar(input[p] ?? "") && input[p + 1] === "-" && input.startsWith("}}", p + 2)) {
        for (const ch of input.slice(p, p + 2)) if (ch === "\n") line++
        p += 4
        emit("right", "}}")
        const m = /^[ \t\r\n]*/.exec(input.slice(p))
        if (m !== null) {
          for (const ch of m[0]) if (ch === "\n") line++
          p += m[0].length
        }
        break
      }
      if (input.startsWith("}}", p)) {
        if (parenDepth > 0) fail("unclosed left paren")
        p += 2
        emit("right", "}}")
        break
      }
      if (p >= input.length) fail("unclosed action")
      const c = input[p] as string
      if (isSpaceChar(c)) {
        let q = p
        while (q < input.length && isSpaceChar(input[q] as string)) q++
        // A space before "-}}" belongs to the closing delimiter.
        if (input.startsWith("-}}", q)) q--
        if (q === p) continue
        emit("space", input.slice(p, q))
        p = q
        continue
      }
      if (c === "=") {
        emit("assign", "=")
        p++
        continue
      }
      if (c === ":") {
        if (input[p + 1] !== "=") fail("expected :=")
        emit("declare", ":=")
        p += 2
        continue
      }
      if (c === "|") {
        emit("pipe", "|")
        p++
        continue
      }
      if (c === ",") {
        emit("comma", ",")
        p++
        continue
      }
      if (c === "(") {
        parenDepth++
        emit("leftParen", "(")
        p++
        continue
      }
      if (c === ")") {
        parenDepth--
        if (parenDepth < 0) fail("unexpected right paren")
        emit("rightParen", ")")
        p++
        continue
      }
      if (c === '"') {
        let q = p + 1
        for (;;) {
          const d = input[q]
          if (d === undefined || d === "\n") fail("unterminated quoted string")
          if (d === "\\") q += 2
          else if (d === '"') break
          else q++
        }
        emit("string", input.slice(p, q + 1))
        p = q + 1
        continue
      }
      if (c === "`") {
        const q = input.indexOf("`", p + 1)
        if (q < 0) fail("unterminated raw quoted string")
        emit("rawString", input.slice(p, q + 1))
        p = q + 1
        continue
      }
      if (c === "'") {
        let q = p + 1
        for (;;) {
          const d = input[q]
          if (d === undefined || d === "\n") fail("unterminated character constant")
          if (d === "\\") q += 2
          else if (d === "'") break
          else q++
        }
        emit("char", input.slice(p, q + 1))
        p = q + 1
        continue
      }
      if (c === "$") {
        let q = p + 1
        while (q < input.length && isAlnum(input[q] as string)) q++
        emit("variable", input.slice(p, q))
        p = q
        continue
      }
      if (c === ".") {
        const n = input[p + 1] ?? ""
        if (n >= "0" && n <= "9") {
          const m = /^[.0-9eE+\-_xXa-fA-FpPi]+/.exec(input.slice(p))
          emit("number", (m as RegExpExecArray)[0])
          p += (m as RegExpExecArray)[0].length
          continue
        }
        let q = p + 1
        while (q < input.length && isAlnum(input[q] as string)) q++
        if (q === p + 1) emit("dot", ".")
        else emit("field", input.slice(p, q))
        p = q
        continue
      }
      if (c === "+" || c === "-" || (c >= "0" && c <= "9")) {
        const m = /^[+-]?(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|[0-9_]*\.?[0-9_]*(?:[eE][+-]?[0-9_]+)?)i?/.exec(
          input.slice(p)
        )
        const s = m?.[0] ?? ""
        if (s === "" || s === "+" || s === "-") fail(`bad number syntax: ${JSON.stringify(input.slice(p, p + 5))}`)
        emit("number", s)
        p += s.length
        continue
      }
      if (isAlnum(c)) {
        let q = p
        while (q < input.length && isAlnum(input[q] as string)) q++
        const word = input.slice(p, q)
        if (word === "true" || word === "false") emit("bool", word)
        else if (word === "nil") emit("nil", word)
        else if (KEYWORDS.has(word)) emit("keyword", word)
        else emit("identifier", word)
        p = q
        continue
      }
      fail(`unrecognized character in action: ${JSON.stringify(c)}`)
    }
    pos = p
  }
  items.push({ type: "eof", val: "", line })
  return items
}

/** Go's strconv.Unquote for the string forms templates use. */
const unquote = (s: string): string => {
  if (s.startsWith("`")) return s.slice(1, -1)
  const body = s.slice(1, -1)
  let out = ""
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string
    if (c !== "\\") {
      out += c
      continue
    }
    const n = body[++i] as string
    switch (n) {
      case "n":
        out += "\n"
        break
      case "t":
        out += "\t"
        break
      case "r":
        out += "\r"
        break
      case "a":
        out += "\x07"
        break
      case "b":
        out += "\b"
        break
      case "f":
        out += "\f"
        break
      case "v":
        out += "\v"
        break
      case "x":
        out += String.fromCharCode(parseInt(body.slice(i + 1, i + 3), 16))
        i += 2
        break
      case "u":
        out += String.fromCodePoint(parseInt(body.slice(i + 1, i + 5), 16))
        i += 4
        break
      case "U":
        out += String.fromCodePoint(parseInt(body.slice(i + 1, i + 9), 16))
        i += 8
        break
      default:
        out += n
    }
  }
  return out
}

const parseNumber = (text: string): number => {
  const t = text.replace(/_/g, "")
  if (/^[+-]?0[xX]/.test(t)) return parseInt(t, 16)
  if (/^[+-]?0[bB]/.test(t)) return parseInt(t.replace(/0[bB]/, ""), 2)
  if (/^[+-]?0[oO]/.test(t)) return parseInt(t.replace(/0[oO]/, ""), 8)
  return Number(t)
}

// ---- parser

/** The named trees one parse defines: the file's own body under its name, then each define and block. */
export type Trees = Map<string, ListNode>

export const parse = (name: string, input: string): Trees => {
  const items = lex(name, input)
  let i = 0
  const trees: Trees = new Map()
  const fail = (msg: string, line?: number): never => {
    throw new TemplateParseError(`template: ${name}:${line ?? items[Math.min(i, items.length - 1)]?.line ?? 0}: ${msg}`)
  }
  const next = (): Item => items[i++] ?? fail("unexpected end")
  const peek = (): Item => items[i] ?? fail("unexpected end")
  const nextNonSpace = (): Item => {
    let t = next()
    while (t.type === "space") t = next()
    return t
  }
  const peekNonSpace = (): Item => {
    let j = i
    while (items[j]?.type === "space") j++
    return items[j] ?? fail("unexpected end")
  }
  const backupNonSpace = () => {
    i--
  }
  const expect = (type: ItemType, context: string): Item => {
    const t = nextNonSpace()
    if (t.type !== type) fail(`unexpected ${JSON.stringify(t.val)} in ${context}`, t.line)
    return t
  }
  const addTree = (tname: string, root: ListNode) => {
    const old = trees.get(tname)
    // Go's associate: an empty definition never replaces a non-empty one.
    if (old !== undefined && isEmptyTree(root) && !isEmptyTree(old)) return
    trees.set(tname, root)
  }

  type End = { readonly kind: "end" } | { readonly kind: "else"; readonly line: number }

  // itemList: nodes up to {{end}} or {{else}}.
  const itemList = (): { list: ListNode; end: End } => {
    const list: ListNode = { type: "list", nodes: [] }
    for (;;) {
      const t = peekNonSpace()
      if (t.type === "eof") fail("unexpected EOF")
      const n = textOrAction()
      if (n !== undefined && "kind" in n) return { list, end: n }
      if (n !== undefined) list.nodes.push(n)
    }
  }

  const textOrAction = (): Node | End | undefined => {
    const t = next()
    switch (t.type) {
      case "text":
        return { type: "text", text: t.val }
      case "left":
        return action()
      default:
        return fail(`unexpected ${JSON.stringify(t.val)} in input`, t.line)
    }
  }

  const action = (): Node | End | undefined => {
    const t = nextNonSpace()
    if (t.type === "keyword") {
      switch (t.val) {
        case "block":
          return blockControl(t.line)
        case "break":
          expect("right", "break")
          return { type: "break", line: t.line }
        case "continue":
          expect("right", "continue")
          return { type: "continue", line: t.line }
        case "else":
          // Leave "if" or "with" pending for else-if chains.
          if (peekNonSpace().type === "keyword" && ["if", "with"].includes(peekNonSpace().val)) {
            return { kind: "else", line: t.line }
          }
          expect("right", "else")
          return { kind: "else", line: t.line }
        case "end":
          expect("right", "end")
          return { kind: "end" }
        case "if":
          return branch("if", t.line)
        case "range":
          return branch("range", t.line)
        case "template":
          return templateControl(t.line)
        case "with":
          return branch("with", t.line)
        case "define":
          return defineControl()
      }
    }
    backupNonSpace()
    return { type: "action", line: t.line, pipe: pipeline("command", "right", t.line) }
  }

  const pipeline = (context: string, end: "right" | "rightParen", line: number): PipeNode => {
    const pipe: PipeNode = { type: "pipe", line, isAssign: false, decl: [], cmds: [] }
    // Declarations: $x := , $x = , and range's $i, $e :=.
    decls: if (peekNonSpace().type === "variable") {
      const save = i
      const v = nextNonSpace()
      const after = peek()
      const afterNonSpace = peekNonSpace()
      if (afterNonSpace.type === "declare" || afterNonSpace.type === "assign") {
        nextNonSpace()
        pipe.isAssign = afterNonSpace.type === "assign"
        pipe.decl.push({ type: "variable", ident: [v.val] })
        break decls
      }
      if (afterNonSpace.type === "comma" && context === "range") {
        nextNonSpace()
        const v2 = expect("variable", "range")
        const op = nextNonSpace()
        if (op.type !== "declare" && op.type !== "assign") fail("range can only initialize variables")
        pipe.isAssign = op.type === "assign"
        pipe.decl.push({ type: "variable", ident: [v.val] }, { type: "variable", ident: [v2.val] })
        break decls
      }
      void after
      i = save
    }
    for (;;) {
      const t = nextNonSpace()
      if (t.type === end) {
        if (pipe.cmds.length === 0) fail(`missing value for ${context}`, t.line)
        return pipe
      }
      switch (t.type) {
        case "bool":
        case "char":
        case "dot":
        case "field":
        case "identifier":
        case "number":
        case "nil":
        case "rawString":
        case "string":
        case "variable":
        case "leftParen":
          backupNonSpace()
          pipe.cmds.push(command(end))
          break
        default:
          fail(`unexpected ${JSON.stringify(t.val)} in ${context}`, t.line)
      }
    }
  }

  const command = (end: "right" | "rightParen"): CommandNode => {
    const cmd: CommandNode = { type: "command", args: [] }
    for (;;) {
      peekNonSpace()
      const op = operand()
      if (op !== undefined) cmd.args.push(op)
      const t = next()
      switch (t.type) {
        case "space":
          continue
        case "right":
        case "rightParen":
          if (t.type !== end) fail(`unexpected ${JSON.stringify(t.val)}`, t.line)
          i--
          return cmd
        case "pipe":
          if (cmd.args.length === 0) fail("missing command")
          return cmd
        default:
          fail(`unexpected ${JSON.stringify(t.val)} in operand`, t.line)
      }
    }
  }

  const operand = (): Node | undefined => {
    const node = term()
    if (node === undefined) return undefined
    if (peek().type === "field") {
      const fields: Array<string> = []
      while (peek().type === "field") fields.push(next().val.slice(1))
      switch (node.type) {
        case "field":
          return { type: "field", ident: [...node.ident, ...fields] }
        case "variable":
          return { type: "variable", ident: [...node.ident, ...fields] }
        case "bool":
        case "string":
        case "number":
        case "nil":
        case "dot":
          return fail(`unexpected . after term`)
        default:
          return { type: "chain", node, field: fields }
      }
    }
    return node
  }

  const term = (): Node | undefined => {
    const t = nextNonSpace()
    switch (t.type) {
      case "identifier":
        return { type: "identifier", ident: t.val }
      case "dot":
        return { type: "dot" }
      case "nil":
        return { type: "nil" }
      case "variable":
        return { type: "variable", ident: [t.val] }
      case "field":
        return { type: "field", ident: [t.val.slice(1)] }
      case "bool":
        return { type: "bool", value: t.val === "true" }
      case "char": {
        const ch = unquote('"' + t.val.slice(1, -1).replace(/"/g, '\\"') + '"')
        return { type: "number", value: ch.codePointAt(0) ?? 0, text: t.val }
      }
      case "number":
        return { type: "number", value: parseNumber(t.val), text: t.val }
      case "leftParen":
        return pipeline("parenthesized pipeline", "rightParen", t.line)
      case "string":
      case "rawString":
        return { type: "string", text: unquote(t.val) }
    }
    backupNonSpace()
    return undefined
  }

  const branch = (kind: "if" | "range" | "with", line: number): Node => {
    const pipe = pipeline(kind, "right", line)
    const { list, end } = itemList()
    let elseList: ListNode | undefined
    if (end.kind === "else") {
      const p = peekNonSpace()
      if (
        (kind === "if" && p.type === "keyword" && p.val === "if") ||
        (kind === "with" && p.type === "keyword" && p.val === "with")
      ) {
        const t = nextNonSpace()
        elseList = { type: "list", nodes: [branch(kind, t.line)] }
      } else {
        const rest = itemList()
        if (rest.end.kind !== "end") fail("expected end; found else")
        elseList = rest.list
      }
    }
    return { type: kind, line, pipe, list, elseList }
  }

  const templateControl = (line: number): Node => {
    const t = nextNonSpace()
    if (t.type !== "string" && t.type !== "rawString") fail("unexpected name in template clause", t.line)
    const tname = unquote(t.val)
    let pipe: PipeNode | undefined
    if (peekNonSpace().type !== "right") pipe = pipeline("template clause", "right", line)
    else nextNonSpace()
    return { type: "template", line, name: tname, pipe }
  }

  const blockControl = (line: number): Node => {
    const t = nextNonSpace()
    if (t.type !== "string" && t.type !== "rawString") fail("unexpected name in block clause", t.line)
    const tname = unquote(t.val)
    const pipe = pipeline("block clause", "right", line)
    const { list, end } = itemList()
    if (end.kind !== "end") fail("unexpected else in block")
    addTree(tname, list)
    return { type: "template", line, name: tname, pipe }
  }

  const defineControl = (): undefined => {
    const t = nextNonSpace()
    if (t.type !== "string" && t.type !== "rawString") fail("unexpected name in define clause", t.line)
    const tname = unquote(t.val)
    expect("right", "define clause")
    const { list, end } = itemList()
    if (end.kind !== "end") fail("unexpected else in define")
    addTree(tname, list)
    return undefined
  }

  const root: ListNode = { type: "list", nodes: [] }
  for (;;) {
    const t = peek()
    if (t.type === "eof") break
    const n = textOrAction()
    if (n === undefined) continue
    if ("kind" in n) return fail(`unexpected {{${n.kind}}}`)
    root.nodes.push(n)
  }
  addTree(name, root)
  return trees
}
