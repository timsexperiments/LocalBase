// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a program the gateway starts gets from its environment (internal/childenv).
 *
 * A backend runs as the same user, so this isn't a boundary against a hostile one. It keeps the
 * gateway's credentials out of a process that doesn't need them, and out of what that process may
 * print, crash with or pass on to what it starts.
 */

/**
 * Mark a name as holding a credential when one is a whole `_`-separated part of it: HF_TOKEN, and
 * not TOKENIZERS_PARALLELISM.
 */
const SECRET_PARTS = new Set([
  "TOKEN",
  "SECRET",
  "SECRETS",
  "PASSWORD",
  "PASSWD",
  "CREDENTIAL",
  "CREDENTIALS",
  "APIKEY"
])

/** The same across parts. */
const SECRET_PHRASES = ["API_KEY", "ACCESS_KEY", "PRIVATE_KEY", "AUTH_SOCK"]

/** Whether a variable of this name stays behind. */
export const withheld = (name: string): boolean => {
  const upper = name.toUpperCase()
  // The gateway's own: its credentials, and how it talks to its service.
  if (upper.startsWith("LOCALBASE_")) return true
  // OTLP headers carry a collector's credentials, for all signals or for one.
  if (upper.startsWith("OTEL_") && upper.endsWith("HEADERS")) return true
  // MYSQL_PWD is a password, and PWD is the working directory.
  if (upper.endsWith("_PWD")) return true
  if (upper.split("_").some((part) => SECRET_PARTS.has(part))) return true
  return SECRET_PHRASES.some((phrase) => upper.includes(phrase))
}

/**
 * `NAME=value` entries without what a program the gateway starts shouldn't have, in their order. A
 * later entry for a name wins in a process's environment, so each entry is judged by itself.
 */
export const clean = (env: ReadonlyArray<string>): Array<string> =>
  env.filter((entry) => {
    const eq = entry.indexOf("=")
    return !withheld(eq < 0 ? entry : entry.slice(0, eq))
  })

/** {@link clean} for an environment as a record, as `process.env` and a child process's `env` are. */
export const cleanRecord = (
  env: Readonly<Record<string, string | undefined>> = process.env
): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !withheld(name)) out[name] = value
  }
  return out
}
