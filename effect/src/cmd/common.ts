// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Small helpers the commands share (Go: intOpt in serve.go, withEnv and contains in keys.go,
 * inputError in config.go, sayIfInstalled in audit.go, shownPath and withHelp in maintenance.go,
 * kinds and kindLabel in models.go and configure.go).
 */
import type { BunServices } from "@effect/platform-bun"
import { Effect, Scope } from "effect"
import { type Command, type Ctx, InputError, inputf, type Option } from "../cli/cli.ts"
import { findError } from "../cli/printable.ts"
import { DocumentError } from "../conf/conf.ts"
import { goStruct } from "../obs/json.ts"
import * as root from "../root/root.ts"
import { printable } from "../termsafe/termsafe.ts"
import { type Env, openEnv } from "./env.ts"

/** The model kinds, in the order commands list them. */
export const KINDS: ReadonlyArray<string> = ["llm", "stt", "tts", "image", "video"]

/** How commands name each kind. */
export const KIND_LABEL: Readonly<Record<string, string>> = {
  llm: "LLM",
  stt: "STT",
  tts: "TTS",
  image: "Image",
  video: "Video"
}

/** An integer option, checked against [lo, hi] when given (Go's intOpt); undefined when absent. */
export const intOpt = (c: Ctx, name: string, lo: number, hi: number): Effect.Effect<number | undefined, InputError> =>
  Effect.flatMap(c.int(name), (n) =>
    n !== undefined && (n < lo || n > hi)
      ? Effect.fail(inputf(`--${name} must be from ${lo} to ${hi}`))
      : Effect.succeed(n)
  )

/** A document the person gave that isn't valid is bad input, in its own words (Go's inputError). */
export const inputError = (err: unknown): unknown => {
  const de = findError(err, (x): x is DocumentError => x instanceof DocumentError)
  return de !== undefined ? inputf(de.message) : err
}

/** Whether a value is a plain record, as Go's `data.(map[string]any)`. */
export const isRecord = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false
  const proto: unknown = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/** A command that runs on the opened root (Go's withEnv); its store closes when it ends. */
export const withEnv =
  <A, E, R>(run: (c: Ctx, e: Env) => Effect.Effect<A, E, R>) =>
  (c: Ctx) =>
    Effect.scoped(
      Effect.gen(function* () {
        const e = yield* openEnv(c.global.root, c.stderr)
        const data = yield* run(c, e)
        if (isRecord(data)) e.audit.withResult(data)
        return data
      })
    )

/** Runs a command in its own scope. */
export const scoped = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, Scope.Scope>> =>
  Effect.scoped(effect)

/**
 * Says what's about to happen when it's the installed service, the one on the default root, in
 * words, before it happens. Anyone reading a script's output should be able to see it.
 */
export const sayIfInstalled = (c: Ctx, dir: string, what: string): Effect.Effect<void> =>
  Effect.map(root.isDefault(dir), (yes) => {
    if (yes) c.error`${what}`
  })

/** The route's word for what userCommand does, by the status it sets. */
export const userAction = (status: string): string =>
  status === "" ? "remove-user" : status === "active" ? "enable-user" : "disable-user"

/** A path as a person reads it and pastes it: nothing in it acts on the terminal. */
export const shownPath = (path: string): string => root.shellQuote(printable(path))

/** An option with this help. */
export const withHelp = (o: Option, help: string): Option => ({ ...o, help })

/** Whether the failure is (or wraps) bad input. */
export const isInputError = (err: unknown): boolean =>
  findError(err, (x): x is InputError => x instanceof InputError) !== undefined

/** A command of this program: its run may use the Bun platform's services. */
export type Cmd = Command<BunServices.BunServices>

/**
 * Marks every plain object in v as a Go struct (goStruct), for a value built in Go's field order,
 * such as one a ported package gives in its JSON shape. Returns v.
 */
export const structDeep = <A>(v: A): A => {
  if (Array.isArray(v)) {
    for (const x of v) structDeep(x)
  } else if (isRecord(v)) {
    goStruct(v)
    for (const x of Object.values(v)) structDeep(x)
  }
  return v
}
