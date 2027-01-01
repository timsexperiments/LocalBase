// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the media command builders share. */
import { Effect } from "effect"
import type { Spec } from "../catalog/spec.ts"
import * as ChildEnv from "../childenv/childenv.ts"
import { output, type RunOptions, spawner } from "../memory/process.ts"
import { errorText } from "../shared/errors.ts"
import type { Access } from "./access.ts"
import { failure, type RuntimeFailure } from "./errors.ts"
import type { Life } from "./life.ts"
import type { Target } from "./target.ts"

/** A backend's command line, as a service starts it. */
export interface ServiceCommand {
  readonly name: string
  readonly bin: string
  readonly dir: string
  readonly args: ReadonlyArray<string>
  /** Added to what the backend inherits. */
  readonly env?: Readonly<Record<string, string>> | undefined
  readonly access: Access
  readonly health: string
  /** 0: the service default. */
  readonly startupMs: number
  /** A transcription backend that passes over audio without speech. */
  readonly detectsVoice?: boolean | undefined
}

/** What a command builder needs from its service. */
export interface CommandContext {
  readonly modality: string
  /** The catalog entry of a model, unless it runs as an import. */
  readonly spec: (t: Target) => Spec | undefined
  /** The managed (or overridden) executable for name. */
  readonly binary: (life: Life, name: string, t: Target) => Effect.Effect<string, RuntimeFailure>
}

const QUESTION_TIMEOUT = "10 seconds"

/** What a backend's program prints for args such as --help, or undefined when it fails or hangs. */
export const askProgram = Effect.fnUntraced(function* (
  program: { readonly bin: string; readonly env?: Readonly<Record<string, string | undefined>> | undefined },
  args: ReadonlyArray<string>,
  options: Omit<RunOptions, "env"> = {}
) {
  const env = { ...ChildEnv.inherited(), ...program.env }
  return yield* output(yield* spawner, program.bin, args, { ...options, env }).pipe(
    Effect.timeoutOrElse({ duration: QUESTION_TIMEOUT, orElse: () => Effect.succeed(undefined) })
  )
})

/** The executable for name, reporting a failure as the backend not being installed. */
export const installedBinary = (c: CommandContext, life: Life, name: string, t: Target) =>
  c
    .binary(life, name, t)
    .pipe(Effect.mapError((e) => failure(`${t.backend.name} is not installed on this device: ${errorText(e)}`)))
