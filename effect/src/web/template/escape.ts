// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * html/template's escaper (escape.go): walks a template's tree once, before its first execution,
 * tracking the HTML context through text, and appends the right escaping functions to every
 * action. A template called from several contexts gets a copy per context. Text in HTML is edited
 * as Go edits it: a stray `<` becomes `&lt;` and HTML comments are dropped.
 */
import {
  Attr,
  Delim,
  JsCtx,
  State,
  UrlPart,
  attrStartStates,
  contextAfterText,
  ctx,
  eq,
  errorCtx,
  isComment,
  isInScriptLiteral,
  mangle,
  type Context
} from "./context.ts"
import {
  copyNode,
  type ActionNode,
  type BranchNode,
  type CommandNode,
  type ListNode,
  type Node,
  type PipeNode,
  type TemplateNode,
  type TextNode
} from "./parse.ts"

interface RangeContext {
  readonly outer: RangeContext | undefined
  readonly breaks: Array<Context>
  readonly continues: Array<Context>
}

/** The trees an escaper reads and adds its context copies to. */
export interface TreeSet {
  readonly trees: Map<string, ListNode>
}

const predefinedEscapers = new Set(["html", "urlquery"])

const equivEscapers: Record<string, string> = {
  _html_template_attrescaper: "html",
  _html_template_htmlescaper: "html",
  _html_template_rcdataescaper: "html",
  _html_template_urlescaper: "urlquery",
  _html_template_urlnormalizer: "urlquery"
}

const normalizeEscFn = (e: string): string => equivEscapers[e] ?? e

const redundantFuncs: Record<string, ReadonlySet<string>> = {
  _html_template_commentescaper: new Set(["_html_template_attrescaper", "_html_template_htmlescaper"]),
  _html_template_cssescaper: new Set(["_html_template_attrescaper"]),
  _html_template_jsregexpescaper: new Set(["_html_template_attrescaper"]),
  _html_template_jsstrescaper: new Set(["_html_template_attrescaper"]),
  _html_template_jstmpllitescaper: new Set(["_html_template_attrescaper"]),
  _html_template_urlescaper: new Set(["_html_template_urlnormalizer"])
}

const identOf = (cmd: CommandNode | undefined): string | undefined => {
  const a = cmd?.args[0]
  return a?.type === "identifier" ? a.ident : undefined
}

const newIdentCmd = (ident: string): CommandNode => ({ type: "command", args: [{ type: "identifier", ident }] })

const appendCmd = (cmds: Array<CommandNode>, cmd: CommandNode): Array<CommandNode> => {
  const last = identOf(cmds[cmds.length - 1])
  const next = identOf(cmd)
  if (last !== undefined && next !== undefined && redundantFuncs[last]?.has(next) === true) return cmds
  return [...cmds, cmd]
}

const ensurePipelineContains = (p: PipeNode, s: Array<string>): void => {
  if (s.length === 0) return
  let pipelineLen = p.cmds.length
  if (pipelineLen > 0) {
    const lastCmd = p.cmds[pipelineLen - 1] as CommandNode
    const esc = identOf(lastCmd)
    if (esc !== undefined && predefinedEscapers.has(esc)) {
      if (p.cmds.length === 1 && lastCmd.args.length > 1) {
        lastCmd.args[0] = { type: "identifier", ident: "_eval_args_" }
        p.cmds = appendCmd(p.cmds, newIdentCmd(esc))
        pipelineLen++
      }
      let dup = false
      s.forEach((escaper, i) => {
        if (normalizeEscFn(esc) === normalizeEscFn(escaper)) {
          s[i] = esc
          dup = true
        }
      })
      if (dup) pipelineLen--
    }
  }
  let newCmds: Array<CommandNode> = p.cmds.slice(0, pipelineLen)
  const inserted = new Set<string>()
  for (const cmd of newCmds) {
    const id = identOf(cmd)
    if (id !== undefined) inserted.add(normalizeEscFn(id))
  }
  for (const name of s) {
    if (!inserted.has(normalizeEscFn(name))) newCmds = appendCmd(newCmds, newIdentCmd(name))
  }
  p.cmds = newCmds
}

/** nudge: the context an action in an ambiguous spot of a tag is in. */
const nudge = (c: Context): Context => {
  switch (c.state) {
    case State.Tag:
      return { ...c, state: State.AttrName }
    case State.BeforeValue:
      return { ...c, state: attrStartStates[c.attr], delim: Delim.SpaceOrTagEnd, attr: Attr.None }
    case State.AfterName:
      return { ...c, state: State.AttrName, attr: Attr.None }
  }
  return c
}

const join = (a: Context, b: Context, nodeName: string): Context => {
  if (a.state === State.Error) return a
  if (b.state === State.Error) return b
  if (a.state === State.Dead) return b
  if (b.state === State.Dead) return a
  if (eq(a, b)) return a
  let c: Context = { ...a, urlPart: b.urlPart }
  if (eq(c, b)) return { ...c, urlPart: UrlPart.Unknown }
  c = { ...a, jsCtx: b.jsCtx }
  if (eq(c, b)) return { ...c, jsCtx: JsCtx.Unknown }
  const c1 = nudge(a)
  const d1 = nudge(b)
  if (!(eq(c1, a) && eq(d1, b))) {
    const e = join(c1, d1, nodeName)
    if (e.state !== State.Error) return e
  }
  return errorCtx(`{{${nodeName}}} branches end in different contexts`)
}

const joinRange = (c0: Context, rc: RangeContext): Context => {
  let c = c0
  for (const b of [...rc.breaks, ...rc.continues]) {
    c = join(c, b, "range")
    if (c.state === State.Error) return c
  }
  return c
}

const SPECIAL_SCRIPT_TAG = /<(script|\/script|!--)/i

class Escaper {
  output = new Map<string, Context>()
  derived = new Map<string, ListNode>()
  called = new Set<string>()
  actionNodeEdits = new Map<ActionNode, Array<string>>()
  templateNodeEdits = new Map<TemplateNode, string>()
  textNodeEdits = new Map<TextNode, string>()
  rangeContext: RangeContext | undefined = undefined

  constructor(readonly ns: TreeSet) {}

  template(name: string): ListNode | undefined {
    return this.ns.trees.get(name) ?? this.derived.get(name)
  }

  escape(c: Context, n: Node): Context {
    switch (n.type) {
      case "action":
        return this.escapeAction(c, n)
      case "break":
        this.rangeContext?.breaks.push({ ...c, n })
        return ctx({ state: State.Dead })
      case "continue":
        this.rangeContext?.continues.push({ ...c, n })
        return ctx({ state: State.Dead })
      case "comment":
        return c
      case "if":
        return this.escapeBranch(c, n, "if")
      case "with":
        return this.escapeBranch(c, n, "with")
      case "range":
        return this.escapeBranch(c, n, "range")
      case "list":
        return this.escapeList(c, n)
      case "template":
        return this.escapeTemplate(c, n)
      case "text":
        return this.escapeText(c, n)
      default:
        return errorCtx(`escaping ${n.type} is unimplemented`)
    }
  }

  escapeAction(c0: Context, n: ActionNode): Context {
    if (n.pipe.decl.length !== 0) return c0
    let c = nudge(c0)
    for (let pos = 0; pos < n.pipe.cmds.length; pos++) {
      const ident = identOf(n.pipe.cmds[pos])
      if (ident !== undefined && predefinedEscapers.has(ident)) {
        if (
          pos < n.pipe.cmds.length - 1 ||
          (c.state === State.Attr && c.delim === Delim.SpaceOrTagEnd && ident === "html")
        ) {
          return errorCtx(`predefined escaper "${ident}" disallowed in template`)
        }
      }
    }
    const s: Array<string> = []
    switch (c.state) {
      case State.Error:
        return c
      case State.URL:
      case State.CSSDqStr:
      case State.CSSSqStr:
      case State.CSSDqURL:
      case State.CSSSqURL:
      case State.CSSURL:
        switch (c.urlPart) {
          case UrlPart.None:
            s.push("_html_template_urlfilter")
          // falls through
          case UrlPart.PreQuery:
            if (c.state === State.CSSDqStr || c.state === State.CSSSqStr) s.push("_html_template_cssescaper")
            else s.push("_html_template_urlnormalizer")
            break
          case UrlPart.QueryOrFrag:
            s.push("_html_template_urlescaper")
            break
          case UrlPart.Unknown:
            return errorCtx(`action appears in an ambiguous context within a URL (line ${n.line})`)
        }
        break
      case State.JS:
        s.push("_html_template_jsvalescaper")
        c = { ...c, jsCtx: JsCtx.DivOp }
        break
      case State.JSDqStr:
      case State.JSSqStr:
        s.push("_html_template_jsstrescaper")
        break
      case State.JSTmplLit:
        s.push("_html_template_jstmpllitescaper")
        break
      case State.JSRegexp:
        s.push("_html_template_jsregexpescaper")
        break
      case State.CSS:
        s.push("_html_template_cssvaluefilter")
        break
      case State.Text:
        s.push("_html_template_htmlescaper")
        break
      case State.RCDATA:
        s.push("_html_template_rcdataescaper")
        break
      case State.Attr:
        break
      case State.AttrName:
      case State.Tag:
        c = { ...c, state: State.AttrName }
        s.push("_html_template_htmlnamefilter")
        break
      case State.Srcset:
        s.push("_html_template_srcsetescaper")
        break
      default:
        if (isComment(c.state)) s.push("_html_template_commentescaper")
        else return errorCtx(`unexpected state ${c.state}`)
    }
    switch (c.delim) {
      case Delim.None:
        break
      case Delim.SpaceOrTagEnd:
        s.push("_html_template_nospaceescaper")
        break
      default:
        s.push("_html_template_attrescaper")
    }
    this.actionNodeEdits.set(n, s)
    return c
  }

  escapeBranch(c: Context, n: BranchNode, nodeName: "if" | "with" | "range"): Context {
    if (nodeName === "range") this.rangeContext = { outer: this.rangeContext, breaks: [], continues: [] }
    let c0 = this.escapeList(c, n.list)
    if (nodeName === "range") {
      if (c0.state !== State.Error) c0 = joinRange(c0, this.rangeContext as RangeContext)
      this.rangeContext = this.rangeContext?.outer
      if (c0.state === State.Error) return c0
      // The loop may run again: its end must lead back into its start.
      this.rangeContext = { outer: this.rangeContext, breaks: [], continues: [] }
      const [c1] = this.escapeListConditionally(c0, n.list, undefined)
      c0 = join(c0, c1, nodeName)
      if (c0.state === State.Error) {
        this.rangeContext = this.rangeContext.outer
        return errorCtx(`on range loop re-entry: ${c0.err ?? ""}`)
      }
      c0 = joinRange(c0, this.rangeContext)
      this.rangeContext = this.rangeContext.outer
      if (c0.state === State.Error) return c0
    }
    const c1 = this.escapeList(c, n.elseList)
    return join(c0, c1, nodeName)
  }

  escapeList(c0: Context, n: ListNode | undefined): Context {
    if (n === undefined) return c0
    let c = c0
    for (const m of n.nodes) {
      c = this.escape(c, m)
      if (c.state === State.Dead) break
    }
    return c
  }

  escapeListConditionally(
    c0: Context,
    n: ListNode,
    filter: ((e: Escaper, c: Context) => boolean) | undefined
  ): [Context, boolean] {
    const e1 = new Escaper(this.ns)
    e1.rangeContext = this.rangeContext
    for (const [k, v] of this.output) e1.output.set(k, v)
    // Derived copies made so far stay visible to the trial.
    for (const [k, v] of this.derived) e1.derived.set(k, v)
    const c = e1.escapeList(c0, n)
    const ok = filter !== undefined && filter(e1, c)
    if (ok) {
      for (const [k, v] of e1.output) this.output.set(k, v)
      for (const [k, v] of e1.derived) this.derived.set(k, v)
      for (const k of e1.called) this.called.add(k)
      for (const [k, v] of e1.actionNodeEdits) this.actionNodeEdits.set(k, v)
      for (const [k, v] of e1.templateNodeEdits) this.templateNodeEdits.set(k, v)
      for (const [k, v] of e1.textNodeEdits) this.textNodeEdits.set(k, v)
    }
    return [c, ok]
  }

  escapeTemplate(c0: Context, n: TemplateNode): Context {
    const [c, name] = this.escapeTree(c0, n.name)
    if (name !== n.name) this.templateNodeEdits.set(n, name)
    return c
  }

  escapeTree(c: Context, name: string): [Context, string] {
    const dname = mangle(c, name)
    this.called.add(dname)
    const out = this.output.get(dname)
    if (out !== undefined) return [out, dname]
    let t = this.template(name)
    if (t === undefined) return [errorCtx(`no such template "${name}"`), dname]
    if (dname !== name) {
      let dt = this.template(dname)
      if (dt === undefined) {
        dt = copyNode(t)
        this.derived.set(dname, dt)
      }
      t = dt
    }
    return [this.computeOutCtx(c, dname, t), dname]
  }

  computeOutCtx(c: Context, name: string, t: ListNode): Context {
    let [c1, ok] = this.escapeTemplateBody(c, name, t)
    if (!ok) {
      const [c2, ok2] = this.escapeTemplateBody(c1, name, t)
      if (ok2) {
        c1 = c2
        ok = true
      }
    }
    if (!ok && c1.state !== State.Error) return errorCtx(`cannot compute output context for template ${name}`)
    return c1
  }

  escapeTemplateBody(c: Context, name: string, t: ListNode): [Context, boolean] {
    const filter = (e1: Escaper, c1: Context): boolean => {
      if (c1.state === State.Error) return false
      if (!e1.called.has(name)) return true
      return eq(c, c1)
    }
    this.output.set(name, c)
    return this.escapeListConditionally(c, t, filter)
  }

  escapeText(c0: Context, n: TextNode): Context {
    let c = c0
    const s = n.text
    let written = 0
    let i = 0
    let b = ""
    while (i !== s.length) {
      const [c1, nread] = contextAfterText(c, s.slice(i))
      const i1 = i + nread
      if (c.state === State.Text || c.state === State.RCDATA) {
        let end = i1
        if (c1.state !== c.state) {
          for (let j = end - 1; j >= i; j--) {
            if (s[j] === "<") {
              end = j
              break
            }
          }
        }
        for (let j = i; j < end; j++) {
          if (
            s[j] === "<" &&
            !s
              .slice(j, j + 9)
              .toUpperCase()
              .startsWith("<!DOCTYPE")
          ) {
            b += s.slice(written, j) + "&lt;"
            written = j + 1
          }
        }
      } else if (isComment(c.state) && c.delim === Delim.None) {
        if (c.state === State.JSBlockCmt) b += /[\n\r\u2028\u2029]/.test(s.slice(written, i1)) ? "\n" : " "
        else if (c.state === State.CSSBlockCmt) b += " "
        written = i1
      }
      if (c.state !== c1.state && isComment(c1.state) && c1.delim === Delim.None) {
        let cs = i1 - 2
        if (c1.state === State.HTMLCmt || c1.state === State.JSHTMLOpenCmt) cs -= 2
        else if (c1.state === State.JSHTMLCloseCmt) cs -= 1
        b += s.slice(written, cs)
        written = i1
      }
      if (isInScriptLiteral(c.state) && SPECIAL_SCRIPT_TAG.test(s.slice(i, i1))) {
        b += s.slice(written, i) + s.slice(i, i1).replace(/<(script|\/script|!--)/gi, "\\x3C$1")
        written = i1
      }
      if (i === i1 && c.state === c1.state) return errorCtx(`infinite loop in escapeText`)
      c = c1
      i = i1
    }
    if (written !== 0 && c.state !== State.Error) {
      if (!isComment(c.state) || c.delim !== Delim.None) b += s.slice(written)
      this.textNodeEdits.set(n, b)
    }
    return c
  }

  commit(): void {
    for (const [name, t] of this.derived) this.ns.trees.set(name, t)
    for (const [n, s] of this.actionNodeEdits) ensurePipelineContains(n.pipe, s)
    for (const [n, name] of this.templateNodeEdits) n.name = name
    for (const [n, text] of this.textNodeEdits) n.text = text
    this.called = new Set()
    this.actionNodeEdits = new Map()
    this.templateNodeEdits = new Map()
    this.textNodeEdits = new Map()
  }
}

/** Escapes the template `name` of a set, once, as html/template does before its first execution. */
export const makeEscaper = (ns: TreeSet) => {
  const esc = new Escaper(ns)
  const done = new Map<string, string | undefined>()
  return (name: string): string | undefined => {
    if (done.has(name)) return done.get(name)
    const result = escapeRoot(name)
    done.set(name, result)
    return result
  }
  function escapeRoot(name: string): string | undefined {
    const root = ns.trees.get(name)
    if (root === undefined) return `html/template: "${name}" is undefined`
    const [c] = esc.escapeTree(ctx(), name)
    if (c.err !== undefined) return `html/template:${name}: ${c.err}`
    if (c.state !== State.Text) return `html/template:${name}: ends in a non-text context`
    esc.commit()
    return undefined
  }
}

export { join as joinContexts }
