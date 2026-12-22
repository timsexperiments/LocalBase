// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Reading and checking the options and files several commands take. */
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { PERMISSIONS } from "../auth/auth.ts"
import { validScopes } from "../auth/keys.ts"
import { validEmail } from "../auth/policy.ts"
import { type Ctx, inputf, type InputError } from "../cli/cli.ts"
import { namedVariable } from "../conf/environment.ts"

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** A required option; field is its name in the message. */
export const required = (c: Ctx, option: string, field: string): Effect.Effect<string, InputError> =>
  c.has(option)
    ? Effect.succeed(c.string(option))
    : Effect.fail(inputf(`${field}: Invalid input: expected string, received undefined`))

/** An integer option from lo to hi; undefined when absent. */
export const intOpt = (c: Ctx, name: string, lo: number, hi: number): Effect.Effect<number | undefined, InputError> =>
  Effect.flatMap(c.int(name), (n) =>
    n !== undefined && (n < lo || n > hi)
      ? Effect.fail(inputf(`--${name} must be from ${lo} to ${hi}`))
      : Effect.succeed(n)
  )

/** A required email address. */
export const emailOption = (c: Ctx, name: string) =>
  Effect.flatMap(required(c, name, name), (v) =>
    validEmail(v) === "" ? Effect.fail(inputf(`${name}: Invalid email address`)) : Effect.succeed(v)
  )

/** A comma-separated permission list in canonical order, empty for none; undefined when absent. */
export const permissionsOption = (c: Ctx, name: string): Effect.Effect<Array<string> | undefined, InputError> => {
  if (!c.has(name)) return Effect.succeed(undefined)
  const v = c.string(name)
  const permissions = v.trim() === "" ? [] : validScopes(v.split(",").map((s) => s.trim()))
  return permissions === undefined
    ? Effect.fail(inputf(`${name}: Invalid option: expected one of "${PERMISSIONS.join(`"|"`)}"`))
    : Effect.succeed(permissions)
}

/** The secret in the environment variable an option names, "" when the option is absent; what names it in messages. */
export const secretFromEnv = (c: Ctx, option: string, field: string, what: string): Effect.Effect<string, InputError> =>
  Effect.gen(function* () {
    if (!c.has(option)) return ""
    const name = c.string(option)
    if (!ENV_NAME_RE.test(name)) {
      return yield* inputf(`${field}: Invalid string: must match pattern ${String(ENV_NAME_RE)}`)
    }
    const secret = yield* namedVariable(name)
    if (secret === "") return yield* inputf(`${what} environment variable ${name} is empty or unavailable.`)
    return secret
  })

/** The bytes of a file a person named; a file that can't be read is bad input. */
export const readInputFile = (
  path: string,
  unreadable = `unable to read ${path}`
): Effect.Effect<Uint8Array, InputError> =>
  Effect.try({ try: (): Uint8Array => readFileSync(path), catch: () => inputf(unreadable) })
