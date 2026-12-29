// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Notices when a model really calls one of the tools a request offers it, which shows that it can. */
import { isObject } from "../shared/guards.ts"

type Obj = Readonly<Record<string, unknown>>

/** Longer arguments aren't kept, so such a call shows nothing. */
const MAX_ARGUMENTS = 64 << 10

const nameOf = (tool: unknown): string => {
  const fn = isObject(tool) ? tool["function"] : undefined
  return isObject(fn) && typeof fn["name"] === "string" ? fn["name"] : ""
}

export class ToolUse {
  private readonly calls = new Map<string, { name: string; args: string }>()

  private constructor(private readonly offered: ReadonlySet<string>) {}

  /** undefined when nothing can be learned: no tools, or a call the engine is told to force. */
  static of(req: Obj): ToolUse | undefined {
    const tools = req["tools"]
    const choice = req["tool_choice"]
    if (!Array.isArray(tools) || (choice !== undefined && choice !== "auto")) return undefined
    const names = new Set(tools.map(nameOf).filter((name) => name !== ""))
    return names.size === 0 ? undefined : new ToolUse(names)
  }

  /** Reads an answer, or one event of a stream, whose calls come in pieces. */
  observe(v: Obj): void {
    const choices = v["choices"]
    for (const choice of Array.isArray(choices) ? choices : []) {
      if (!isObject(choice)) continue
      const part = choice["message"] ?? choice["delta"]
      const calls = isObject(part) ? part["tool_calls"] : undefined
      for (const [i, call] of (Array.isArray(calls) ? calls : []).entries()) {
        if (!isObject(call) || !isObject(call["function"])) continue
        const key = `${String(choice["index"])}:${String(call["index"] ?? i)}`
        const kept = this.calls.get(key) ?? { name: "", args: "" }
        const { name, arguments: args } = call["function"]
        if (typeof name === "string") kept.name += name
        if (typeof args === "string" && kept.args.length <= MAX_ARGUMENTS) kept.args += args
        this.calls.set(key, kept)
      }
    }
  }

  /** Whether there was any call, of whatever kind. */
  tried(): boolean {
    return this.calls.size > 0
  }

  /** Whether a finished answer has a call that can be run: of a tool it was offered, with readable arguments. */
  called(fits: (args: Obj) => boolean = () => true): boolean {
    return [...this.calls.values()].some(({ name, args }) => {
      if (!this.offered.has(name) || args.length > MAX_ARGUMENTS) return false
      try {
        const read: unknown = JSON.parse(args)
        return isObject(read) && fits(read)
      } catch {
        return false
      }
    })
  }
}
