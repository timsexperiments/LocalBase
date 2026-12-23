#!/usr/bin/env bun
// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `local-base`: runs the command tree (cmd/app.ts) on the process's arguments and exits with its code.
 * Outside a release build it also starts the reliability lab's debug listener when asked to
 * (cmd/labdebug.ts).
 */
import { taskArguments } from "./windows/task.ts"
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Cause, Effect, Exit, Runtime } from "effect"
import { app } from "./cmd/app.ts"
import { outliveReader } from "./cmd/brokenPipe.ts"
import { liveFibers, startLabDebug } from "./cmd/labdebug.ts"
import { stoppedCleanly } from "./cmd/signals.ts"
import { environment, valueOf } from "./conf/environment.ts"

outliveReader(process.stdout)
outliveReader(process.stderr)

const args =
  process.platform === "win32" && process.argv[2] === "--windows-task" ? taskArguments() : process.argv.slice(2)
Effect.flatMap(valueOf(environment.labDebugAddress), (address) => {
  const program = app().run(args)
  // With the listener on, every fiber is counted; without it, nothing watches them.
  return startLabDebug(address) === undefined ? program : Effect.withSupervisor(program, liveFibers)
}).pipe(
  Effect.provide(BunServices.layer),
  BunRuntime.runMain({
    teardown: (exit, onExit) => {
      if (Exit.isSuccess(exit)) return onExit(typeof exit.value === "number" ? exit.value : 0)
      // A signal stops serve and logs --follow by interrupting them; a stop that went as asked is a
      // clean exit.
      if (stoppedCleanly() && Cause.hasInterruptsOnly(exit.cause)) return onExit(0)
      return Runtime.defaultTeardown(exit, onExit)
    }
  })
)
