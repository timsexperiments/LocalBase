// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Where a data directory keeps its files. */
import { join, resolve } from "node:path"

export interface RootPaths {
  readonly root: string
  readonly database: string
  readonly logs: string
  readonly runtimes: string
  readonly llmModels: string
}

export const rootPaths = (dir: string): RootPaths => {
  const root = resolve(dir)
  return {
    root,
    database: join(root, "local-base.db"),
    logs: join(root, "logs"),
    runtimes: join(root, "bin", "runtimes"),
    llmModels: join(root, "models", "llm")
  }
}
