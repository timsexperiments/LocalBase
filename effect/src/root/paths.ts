// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The LocalBase data directory: `--root`, else `$LOCALBASE_ROOT`, else
 * `~/.local/share/local-base` (internal/root/root.go).
 */
import { homedir } from "node:os"
import { join, resolve } from "node:path"

export interface RootPaths {
  readonly root: string
  readonly database: string
  readonly logs: string
  readonly runtimes: string
  readonly llmModels: string
}

export const resolveRoot = (flag: string | undefined, env: NodeJS.ProcessEnv = process.env): RootPaths => {
  const root = resolve(flag ?? env.LOCALBASE_ROOT ?? join(homedir(), ".local", "share", "local-base"))
  return {
    root,
    database: join(root, "local-base.db"),
    logs: join(root, "logs"),
    runtimes: join(root, "bin", "runtimes"),
    llmModels: join(root, "models", "llm")
  }
}
