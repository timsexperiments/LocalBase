// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The `local-base` command tree (cmd/localbase/main.go). Commands follow the TypeScript CLI's names,
 * options and JSON envelopes; see docs/DESIGN.md §5.
 *
 * The order is Go's (the TS command order). Commands of the other command units go where Go puts
 * them, marked below.
 */
import type { BunServices } from "@effect/platform-bun"
import { accessCommand } from "./access.ts"
import { backupCommand, restoreCommand } from "./backup.ts"
import { connectCommand } from "./connect.ts"
import { diagnosticsCommand } from "./diagnostics.ts"
import { authProfilesCommand, backendsCommand } from "./imports.ts"
import { upgradeCommand } from "./upgrade.ts"
import { App, type Writer } from "../cli/cli.ts"
import { get as buildInfo, Version } from "../version/version.ts"
import { explainError } from "./busy.ts"
import type { Cmd } from "./common.ts"
import { configCommand } from "./config.ts"
import { configureCommand } from "./configure.ts"
import { doctorCommand } from "./doctor.ts"
import { initCommand, keysCommand } from "./keys.ts"
import { logsCommand } from "./logs.ts"
import { maintenanceCommands } from "./maintenance.ts"
import { modelsCommand } from "./models.ts"
import { serveCommand } from "./serve.ts"
import { serviceCommands } from "./service.ts"
import { smokeCommand } from "./smoke.ts"
import { speechCommand } from "./speech.ts"
import { usageCommand } from "./usage.ts"
import { buildJSON, versionCommand } from "./version.ts"
import { voicesCommand } from "./voices.ts"

/** Where the App writes; process.stdout and process.stderr by default. */
export interface AppIO {
  readonly stdout?: Writer
  readonly stderr?: Writer
}

/** The commands, in Go's order. */
export const commands = (): Array<Cmd> => [
  configCommand(),
  initCommand(),
  configureCommand(),
  doctorCommand(),
  modelsCommand(),
  serveCommand(),
  ...serviceCommands(),
  logsCommand(),
  diagnosticsCommand(),
  smokeCommand(),
  keysCommand(),
  connectCommand(),
  usageCommand(),
  upgradeCommand(),
  backupCommand(),
  restoreCommand(),
  accessCommand(),
  backendsCommand(),
  authProfilesCommand(),
  voicesCommand(),
  speechCommand(),
  ...maintenanceCommands(),
  versionCommand()
]

/** The local-base program (Go's app()). */
export const app = (io: AppIO = {}): App<BunServices.BunServices> =>
  new App<BunServices.BunServices>({
    name: "local-base",
    version: Version,
    versionDetails: () => buildJSON(buildInfo()),
    summary: "Local AI installer, manager, and OpenAI-compatible gateway",
    default: "configure",
    explainError,
    root: { name: "", sub: commands() },
    ...(io.stdout === undefined ? {} : { stdout: io.stdout }),
    ...(io.stderr === undefined ? {} : { stderr: io.stderr })
  })
