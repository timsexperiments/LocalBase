// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The LOCALBASE_* process overrides of the in-memory config (internal/conf/env.go).
 */
import { Config, Effect, Option } from "effect"
import type { Config as StoreConfig } from "../store/config.ts"
import { DocumentError } from "./conf.ts"

/** The variables applyEnv reads. */
export const ENV_NAMES = [
  "LOCALBASE_HOST",
  "LOCALBASE_STT_HOST",
  "LOCALBASE_PORT",
  "LOCALBASE_STT_PORT",
  "LOCALBASE_CTX_SIZE"
] as const

/** strconv.Atoi's syntax: an optional sign and decimal digits, within int64. */
const atoi = (v: string): number | undefined => {
  if (!/^[+-]?\d+$/.test(v)) return undefined
  const n = BigInt(v)
  if (n < -(2n ** 63n) || n > 2n ** 63n - 1n) return undefined
  return Number(n)
}

/**
 * Applies LOCALBASE_HOST, LOCALBASE_PORT, LOCALBASE_STT_HOST, LOCALBASE_STT_PORT and
 * LOCALBASE_CTX_SIZE to cfg, as TS does for every command. They are never saved. An empty variable
 * is unset. A number that isn't one, or is out of range, is a DocumentError (bad input); the
 * variables before it are applied by then, as in Go.
 */
export const applyEnvFrom = (
  cfg: StoreConfig,
  getenv: (name: string) => string | undefined
): DocumentError | undefined => {
  const str = (name: string, set: (v: string) => void) => {
    const v = getenv(name) ?? ""
    if (v !== "") set(v)
  }
  const num = (name: string, set: (n: number) => void, lo: number, hi: number): DocumentError | undefined => {
    const v = getenv(name) ?? ""
    if (v === "") return undefined
    const n = atoi(v)
    if (n === undefined || n < lo || n > hi) {
      return new DocumentError({ message: `${name}: must be an integer from ${lo} to ${hi}` })
    }
    set(n)
    return undefined
  }
  str("LOCALBASE_HOST", (v) => (cfg.host = v))
  str("LOCALBASE_STT_HOST", (v) => (cfg.sttHost = v))
  return (
    num("LOCALBASE_PORT", (n) => (cfg.port = n), 1, 65535) ??
    num("LOCALBASE_STT_PORT", (n) => (cfg.sttPort = n), 1, 65535) ??
    num("LOCALBASE_CTX_SIZE", (n) => (cfg.ctxSize = n), 2048, 2_147_483_647)
  )
}

const Env = Config.all(Object.fromEntries(ENV_NAMES.map((name) => [name, Config.option(Config.String(name))])))

/** applyEnvFrom over the environment, read through Effect's Config. */
export const applyEnv = Effect.fn("conf.applyEnv")(function* (cfg: StoreConfig) {
  const env = yield* Env
  const err = applyEnvFrom(cfg, (name) => {
    const v = env[name]
    return v === undefined ? undefined : Option.getOrUndefined(v)
  })
  if (err !== undefined) return yield* err
})
