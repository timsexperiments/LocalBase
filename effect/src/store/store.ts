// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The LocalBase SQLite database: `import * as Store from "../store/store.ts"`.
 *
 * `Store.open(path)` gives a {@link Store} handle; `Store.layer(path)` provides it as a service
 * together with its `SqlClient`.
 */
import { Context, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { type OpenError, openScoped, type Store } from "./handle.ts"

export * from "./config.ts"
export * from "./errors.ts"
export * from "./modelChoices.ts"
export {
  BUSY_TIMEOUT_MS,
  dsn,
  open,
  openReadOnly,
  openReadOnlyQuiet,
  openReadOnlyWith,
  openScoped,
  Store,
  WAL_SIZE_LIMIT
} from "./handle.ts"
export type { OpenError } from "./handle.ts"
export { HELD_DESCRIPTORS, holdFileFor as holdFile } from "./heldFile.ts"
export * from "./keys.ts"
export * from "./records.ts"
export { createDatabase, SCHEMA_VERSION, schemaDifferences, schemaVersion } from "./schema.ts"
export { changesOf, connect, makeClient } from "./sqlite.ts"
export * from "./settings.ts"
export {
  checkWALBelongs,
  forgetWALOwner,
  inWAL,
  NOTICE_COPY,
  privateCopyFor as privateCopy,
  readablePathFor as readablePath,
  readCopies,
  type ReadCopy,
  removeReadCopy,
  SIDECARS
} from "./walFiles.ts"

/** The open store, as a service. */
export class Service extends Context.Service<Service, Store>()("localbase/store/Store") {}

/** Opens the database at path for the layer's lifetime: the store, and its SqlClient. */
export const layer = (path: string): Layer.Layer<Service | SqlClient.SqlClient, OpenError> =>
  Layer.effectContext(
    Effect.map(openScoped(path), (s) => Context.make(Service, s).pipe(Context.add(SqlClient.SqlClient, s.sql)))
  )
