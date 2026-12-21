#!/usr/bin/env bun
// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `local-base`: the Effect build of LocalBase's gateway and CLI (cmd/localbase/main.go). The
 * command tree is src/cmd/app.ts; this runs it on the process's arguments and exits with its code.
 * Outside a release build it also starts the reliability lab's debug listener when asked to
 * (src/cmd/labdebug.ts, Go's lab_debug.go init).
 */
import { taskArguments } from "./windows/task.ts"
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Cause, Effect, Exit, Runtime } from "effect"
import { app } from "./cmd/app.ts"
import { LAB_DEBUG_ENV, liveFibers, startLabDebug } from "./cmd/labdebug.ts"
import { stoppedCleanly } from "./cmd/signals.ts"
import { releaseBuild } from "./version/version.ts"

// With the listener on, every fiber is counted (its goroutines); without it, nothing watches them.
const lab = startLabDebug(process.env[LAB_DEBUG_ENV], releaseBuild())

const args =
  process.platform === "win32" && process.argv[2] === "--windows-task" ? taskArguments() : process.argv.slice(2)
app()
  .run(args)
  .pipe(
    (program) => (lab === undefined ? program : Effect.withSupervisor(program, liveFibers)),
    Effect.provide(BunServices.layer),
    BunRuntime.runMain({
      teardown: (exit, onExit) => {
        if (Exit.isSuccess(exit)) return onExit(typeof exit.value === "number" ? exit.value : 0)
        // A signal stops serve and logs --follow by interrupting them; a stop that went as asked is a
        // clean exit (Go's Run returns nil).
        if (stoppedCleanly() && Cause.hasInterruptsOnly(exit.cause)) return onExit(0)
        return Runtime.defaultTeardown(exit, onExit)
      }
    })
  )
