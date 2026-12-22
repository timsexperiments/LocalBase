// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a program the gateway starts gets from its environment. */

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

/** This process's environment, as `NAME=value` entries. */
export const inherited = (): Array<string> =>
  Object.entries(process.env).flatMap(([name, value]) => (value === undefined ? [] : [`${name}=${value}`]))

/** {@link clean} for an environment as a record, as a child process's `env` is: this process's unless given. */
export const cleanRecord = (
  env: Readonly<Record<string, string | undefined>> = process.env
): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !withheld(name)) out[name] = value
  }
  return out
}
