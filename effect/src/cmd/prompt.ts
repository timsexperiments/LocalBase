// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Asking a person at a terminal (Go's isTerminal and the "Continue? [y/N]" questions of upgrade and
 * restore). The read is interruptible: an interrupt at the question still ends the run and lets its
 * finalizers remove what it made.
 */
import { Effect } from "effect"

/** Whether stdin is a terminal (Go's isTerminal(os.Stdin)). */
export const stdinIsTerminal = (): boolean => process.stdin.isTTY === true

/**
 * One line from stdin, with its line ending; at end of input, what came before it ("" for nothing).
 * The second value says whether input ended before a newline (Go's io.EOF).
 */
export const readLine: Effect.Effect<{ readonly line: string; readonly eof: boolean }> = Effect.callback((resume) => {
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
