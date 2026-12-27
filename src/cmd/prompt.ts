// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Asking a person at a terminal. The read is interruptible: an interrupt at the question still ends the run and lets its
 * finalizers remove what it made.
 */
import { Effect } from "effect"
import { type Ctx, inputf } from "../cli/cli.ts"
import { commandError } from "./errors.ts"

const stdinIsTerminal = (): boolean => process.stdin.isTTY === true

/**
 * One line from stdin, with its line ending; at end of input, what came before it ("" for nothing).
 * The second value says whether input ended before a newline.
 */
const readLine: Effect.Effect<{ readonly line: string; readonly eof: boolean }> = Effect.callback((resume) => {
  const stdin = process.stdin
  let text = ""
  const done = (eof: boolean) => {
    stdin.off("data", onData)
    stdin.off("end", onEnd)
    stdin.off("error", onEnd)
    stdin.pause()
    resume(Effect.succeed({ line: text, eof }))
  }
  const onData = (chunk: Buffer | string) => {
    text += typeof chunk === "string" ? chunk : chunk.toString("utf8")
    const nl = text.indexOf("\n")
    if (nl >= 0) {
      text = text.slice(0, nl + 1)
      done(false)
    }
  }
  const onEnd = () => done(true)
  stdin.on("data", onData)
  stdin.on("end", onEnd)
  stdin.on("error", onEnd)
  stdin.resume()
  return Effect.sync(() => {
    stdin.off("data", onData)
    stdin.off("end", onEnd)
    stdin.off("error", onEnd)
    stdin.pause()
  })
})

/** Asks whether to go on. --yes answers it, and a run that can't be asked fails with `needYes`. */
export const confirm = (c: Ctx, needYes: string) =>
  Effect.gen(function* () {
    if (c.bool("yes")) return
    if (c.global.json || c.global.nonInteractive || !stdinIsTerminal()) return yield* inputf(needYes)
    c.stderr.write("Continue? [y/N] ")
    const { line, eof } = yield* readLine
    // /dev/null looks like a terminal, and answers nothing.
    if (eof && line === "") return yield* inputf(needYes)
    if (!["y", "yes"].includes(line.trim().toLowerCase())) {
      return yield* commandError("Stopped. Nothing was changed.")
    }
  })
