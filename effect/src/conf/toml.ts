// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Result } from "effect"

const attempt = (text: string): Result.Result<Record<string, unknown>, string> => {
  try {
    return Result.succeed(Bun.TOML.parse(text) as Record<string, unknown>)
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    // Bun quotes an unquoted value back, and that value may be a secret.
    return Result.fail(message.replace(/: ".*/s, ""))
  }
}

/** Parses a configuration file. A failure names the first line at which the problem shows. */
export const parseToml = (text: string): Result.Result<Record<string, unknown>, string> => {
  const whole = attempt(text)
  if (Result.isSuccess(whole)) return whole
  const lines = text.split("\n")
  const line = lines.findIndex((_, i) => {
    const part = attempt(lines.slice(0, i + 1).join("\n"))
    return Result.isFailure(part) && part.failure === whole.failure
  })
  return Result.fail(`line ${line + 1}: ${whole.failure}`)
}
