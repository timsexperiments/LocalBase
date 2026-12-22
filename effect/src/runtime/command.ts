// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the media command builders share. */
import { Effect } from "effect"
import type { Spec } from "../catalog/spec.ts"
import { errorText } from "../shared/errors.ts"
import { failure, type RuntimeFailure } from "./errors.ts"
import type { Life } from "./life.ts"
import type { Target } from "./target.ts"

/** A backend's command line, as a service starts it. */
export interface ServiceCommand {
  readonly name: string
  readonly bin: string
  readonly dir: string
  readonly args: ReadonlyArray<string>
  /** `NAME=value` entries; undefined: the gateway's own. */
  readonly env: ReadonlyArray<string> | undefined
  readonly health: string
  /** 0: the service default. */
  readonly startupMs: number
}

/** What a command builder needs from its service. */
export interface CommandContext {
  readonly modality: string
  /** The catalog entry of a model, unless it runs as an import. */
  readonly spec: (t: Target) => Spec | undefined
  /** The managed (or overridden) executable for name. */
  readonly binary: (life: Life, name: string, t: Target) => Effect.Effect<string, RuntimeFailure>
}

/** The executable for name, reporting a failure as the backend not being installed. */
export const installedBinary = (c: CommandContext, life: Life, name: string, t: Target) =>
  c
    .binary(life, name, t)
    .pipe(Effect.mapError((e) => failure(`${t.backend.name} is not installed on this device: ${errorText(e)}`)))

/** The environment a process inherits, as `NAME=value` entries. */
export const environ = (): Array<string> =>
  Object.entries(process.env).flatMap(([k, v]) => (v === undefined ? [] : [`${k}=${v}`]))
