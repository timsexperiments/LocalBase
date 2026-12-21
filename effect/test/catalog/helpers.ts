// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Shared by the catalog tests: temporary directories, effects run with a test environment, logs. */
import { afterAll } from "bun:test"
import { ConfigProvider, Effect, Logger, References } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Catalog } from "../../src/catalog/catalog.ts"
import { loadLayers, type RemoteLayer } from "../../src/catalog/catalog.ts"

const dirs: Array<string> = []

afterAll(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** A fresh directory, removed after the test file. */
export const tempDir = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-catalog-")))
  dirs.push(d)
  return d
}

/** A logged line: level, message and annotations. */
export interface Logged {
  readonly level: string
  readonly message: unknown
  readonly annotations: Record<string, unknown>
}

/**
 * Runs an effect with this environment (LOCALBASE_CATALOG_FEED_URL is unset unless given) and
 * collects what it logs.
 */
export const run = async <A, E>(
  e: Effect.Effect<A, E>,
  env: Record<string, string> = {}
): Promise<{ readonly value: A; readonly logs: Array<Logged> }> => {
  const logs: Array<Logged> = []
  const logger = Logger.make(({ message, fiber, logLevel }) => {
    logs.push({ level: logLevel, message, annotations: { ...fiber.getRef(References.CurrentLogAnnotations) } })
  })
  const value = await Effect.runPromise(
    e.pipe(
      Effect.provide(Logger.layer([logger])),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))
    )
  )
  return { value, logs }
}

/** The value of an effect run with {@link run}. */
export const value = async <A, E>(e: Effect.Effect<A, E>, env: Record<string, string> = {}): Promise<A> =>
  (await run(e, env)).value

/** loadLayers run synchronously, failing the test on an error. */
export const layers = (userDir: string, remote?: RemoteLayer): Catalog => Effect.runSync(loadLayers(userDir, remote))
