<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: store

The LocalBase SQLite database (`internal/store`). The Effect store opens it as Go does (migrated, in
write-ahead logging, writable) and writes the same rows.

## Ported

`src/store/store.ts` re-exports everything callers need: `import * as Store from "../store/store.ts"`.

| Go                                               | Effect            | Shape                                                                                                                                                                                                                                                                |
| ------------------------------------------------ | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store.go`, `dsn.go`                             | `handle.ts`       | `open`, `openScoped`, `openReadOnly`, `openReadOnlyQuiet`, `openReadOnlyWith(path, notice)`, `dsn`, `Store` (the handle: `sql`, `close`, `writeFailed`, every Go method), `WAL_SIZE_LIMIT`, `BUSY_TIMEOUT_MS`; `Store.Service` and `Store.layer(path)` in `store.ts` |
| `migrations/`, `loadMigrations`                  | `migrations.ts`   | the `.sql` files imported `with { type: "text" }` and the journal as JSON, so a compiled binary carries their exact bytes; `loadMigrations`, `MIGRATION_FILES`                                                                                                       |
| `goschema.go`                                    | `goschema.ts`     | `GO_SCHEMA` (Go's statements byte for byte), `GO_SCHEMA_VERSION`, imported models, backend choices, settings (`setting`, `setSetting`, `settingInt`, the opt-ins and keys), placements, `now`                                                                        |
| `config.go`, `activation.go`                     | `config.ts`       | `Config`, `MemoryReserve`, `KINDS`, `DEFAULT_LLMS_KEY`, `defaultLlmList`, `cloneConfig`, `emptyConfig`, `loadConfig`, `hasConfig`, `saveConfig`, `saveConfigMarking`, `staticFingerprint`, the restart record                                                        |
| `keys.go`                                        | `keys.ts`         | `APIKey`, `hashKey`, `keyActive`, `uuid`, `newRawKey`, list/resolve/create(+expiring)/byId/revoke/rotate/setScopes/delete                                                                                                                                            |
| `capabilities.go`, `observed.go`, `voices.go`    | `records.ts`      | runtime capabilities, observed peaks, voices                                                                                                                                                                                                                         |
| `schema.go`                                      | `schema.ts`       | `Shape`, `readShape(sql)`, `createSchemaAt(sql, level)`, `expectedShape(level)`, `unexpected`, `goTables`, `migrationCount`, `collapse`                                                                                                                              |
| `held_file.go`                                   | `heldFile.ts`     | the shared descriptor per file (by dev:ino), `readFile`, `fileID`; `Store.holdFile(path)` returns the let-go function                                                                                                                                                |
| `wal_files.go`                                   | `walFiles.ts`     | `SIDECARS`, tokens, the owner record, `checkWALBelongs`, `forgetWALOwner`, `inWAL`, private copies (`readablePath`, `privateCopy`, sweeping, `readCopies`, `removeReadCopy`), the stage lock (`flock` through `bun:ffi`)                                             |
| `busy.go`, `read_error.go`, the `Err…` values    | `errors.ts`       | `isBusy`, `BusyError`, `ReadError` (+ `READ_*`), `InUseError` (ErrInUse), `NotConfiguredError`, `KeyNotFoundError`, `WALRefusedError`, `StoreError`                                                                                                                  |
| `transactions_test.go`'s table, `export_test.go` | `transactions.ts` | `TRANSACTION_SITES` (Go's names, the auth and usage sites included) and `transaction(sql, site, effect)`, which every transaction goes through                                                                                                                       |
| `pool.go`, `pool_one.go`                         | `sqlite.ts`       | one `bun:sqlite` connection per store under the Effect SQL client (`makeClient`, `connect`); see below                                                                                                                                                               |

Callers: none outside the unit yet. `config/GatewayConfig.ts` belongs to the conf unit and is left as it was:
`serve` still reads the config row over its own `query_only` connection, without migrating, and
`test/database.test.ts` still checks that. Switching `serve` to `Store.layer` and `loadConfig` changes what `serve`
does to the database (migrations, WAL, the -wal-owner file, application_id) and how a failed read is reported, so
it is the conf unit's change to make. `test/fixture.ts` writes the migration journal rows, so the store opens a
fixture root as its own.

Checked by hand against the Go build (`.scratch/xcheck`, not committed): a database each build created and wrote
opens in the other with every row (settings, keys with `<`/`&` in scopes encoded as Go's `json.Marshal`, the default
LLM list), and a Go process writing, reading, opening and closing beside an open Effect store leaves its -wal and
writes in place.

## Go tests ported

- `test/store/store.test.ts`: `store_test.go` (the pinned 0.1.0 hashes, the fresh journal, the TS database behind
  `LOCALBASE_TEST_TS_DB`), `dsn_test.go` (all five awkward names, plus Go's DSN strings), `activation_test.go` (2),
  `voices_test.go`, `keys_resolve_test.go`, `schema_guard_test.go`, `goschema_test.go`, `imports_optin_test.go`
  (2), `placement_test.go` (2), `saveconfig_test.go` (2), `one_connection_test.go` for the store's sites. Plus a
  config round trip, the key lifecycle, records, `settingInt`, and `unexpected` on a changed shape.
- `test/store/wal.test.ts`: `wal_test.go` (settings and mode not re-pinned, both checked on the one connection, rollback converted, a file can't choose,
  held exclusively fails plainly, one file on close, `WriteFailed`), `busy_test.go` (2), `permissions_test.go` (3),
  `held_file_test.go` (lock kept, a command closing beside a store, SQLite's guard, held files), `rollback_test.go`.
- `test/store/readonly.test.ts`: every test in `read_only_test.go`.
- `test/store/sources.test.ts`: `TestEveryTransactionIsClassified` and `TestOnlyThisFileOpensADatabase`, reading the
  TypeScript sources (every transaction goes through `transaction()` with a listed site, `withTransaction` nowhere
  else; only the allowed store functions open files; nothing else opens what names the database).

Go re-runs its test binary for a second process; here that is `test/store/probe.ts`, run with `bun`.

Not ported:

- `pool_test.go`, `pool_one_test.go`, `pool_one_ran_test.go` (`TestThePoolIsBounded`, `TestNothingNeedsTwoConnections`,
  `notRun`, `plainOutput`): they test Go's `database/sql` pool and a `go test -tags=poolofone` rerun. There is one
  connection here; a test shows work queued behind a transaction runs when it ends.
- `one_connection_test.go`'s auth and usage sites: those units aren't ported.

## Deliberate differences

- **One connection.** `bun:sqlite` is synchronous, so a second connection in the process wouldn't run anything at the
  same time; the client's semaphore serializes statements and holds the connection for a transaction. Writable
  transactions begin `BEGIN IMMEDIATE` (Go's `_txlock=immediate`). A busy wait (up to 5 s) blocks the event loop,
  as it blocks a goroutine in Go. Statements are prepared and finalized each time, so `close` really closes.
- **macOS's SQLite.** Bun uses the system SQLite on macOS (Apple's 3.51), which differs from modernc's:
  - it keeps the -wal after the last close unless told: every store connection sets
    `SQLITE_FCNTL_PERSIST_WAL` off, so a clean close leaves one file as in Go;
  - it can't open a WAL database read-only unless its -wal and -shm are there. A private copy is therefore opened
    read-write with `PRAGMA query_only`, and an in-place read-only open that fails `SQLITE_CANTOPEN` (a -shm with no
    -wal) falls back to a private copy;
  - a raw open and close of the database doesn't let another process take it exclusively, so the control in
    `SQLite's guard keeps a -wal when a lock is lost` expects "refused" on macOS; the rest of that test is unchanged.
- **Errors** are typed. SQL failures are `SqlError` (from `effect/sql`), with SQLite's error as the cause;
  `isBusy` finds SQLITE_BUSY/LOCKED anywhere in the cause chain. Go's wrapped messages (`migration <tag>: …`, `could
not set the database's journal mode: …`, `go schema: …`, `config selected_*_models: …`) are `StoreError`s with the
  same text, though SQLite's part is SQLite's own message rather than modernc's.
- **Scan.** `loadConfig` and the restart fingerprint read the row as Go's `row.Scan` does: NULL fails for every field,
  an int takes only whole numbers or integer text, a float only numbers, a bool only 0, 1 or `strconv.ParseBool`'s
  words. The failure names the column as `database/sql` does (`sql: Scan error on column index N, name "x": …`);
  the text after that is close to Go's, not byte for byte. JSON id and scope lists take a `null` element as `""`, as
  `json.Unmarshal` into `[]string` does.
- **Closing** takes the connection's semaphore first, so a statement or transaction another fiber holds finishes
  and commits, as Go's `DB.Close` lets a `Tx`'s connection finish. A copy that can't be removed (sweeping, or on
  close) is left without an error, as Go ignores `os.RemoveAll`'s.
- **API shapes.** `setting` succeeds with `undefined` for unset (Go's `"", false`); optional values are `undefined`,
  not nil pointers; `createAPIKey`/`rotateAPIKey` return `{ key, raw }`; `privateCopy`/`readablePath` return
  `{ read, done }`. `writeFailed` logs through Effect's logger with the same message and `event` annotation.
- **Environment.** HOME, XDG_CACHE_HOME and TMPDIR (where copies go) are read through `Config`, so tests pass a
  `ConfigProvider` and never reach the real cache folder.

## Left undone

- Nothing in the unit's Go code. Callers that are other units (auth, usage, conf, backup, cmd) should use
  `Store.Service`/`Store.open` and `transaction()` with their Go site names when they are ported; `auth/Auth.ts` still
  queries `api_keys` itself, over the `query_only` connection GatewayConfig provides. The conf unit should move `databaseLayer` to `Store.layer`
  and `resolveSettings` to `loadConfig` (see Callers).
