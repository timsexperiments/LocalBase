<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: backup

`local-base backup` and `local-base restore` (`internal/backup`): a gzip'd tar of a root's settings, keys, sign-in,
catalog, backends and voices, and the restore that reads one into a private directory, checks every part of it
with the validators the gateway uses, reports what it would change, and on a yes moves it in under a journal that a
crash or `restore --undo` can play back.

## Ported

| Go                                     | Effect                                           | Shape                                                                                                                                                                                                  |
| -------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `backup.go`                            | `src/backup/backup.ts`, `layout.ts`              | `create` (Go's `Create`) → `Result`; `survey`, `placeFile`, `warning`, `defaultDir`, `abandoned`; the constants and size limits, `holdable`, `maxBytesOf`, `sweep`, `newTemporary` live in `layout.ts` |
| tar and gzip (Go's `archive/tar`)      | `src/backup/tar.ts`                              | ustar/PAX writer and reader, a gzip reader that refuses a second member or bytes after the end, `GzipWriter` over a descriptor                                                                         |
| `restore.go`, `restore_journal.go`     | `src/backup/restore.ts`, `journal.ts`            | `stage` → `Staged` (`report`, `discard()`, `commit()`), `undoRestore` (exported as `undo`), `readJournal`, the journal codec                                                                           |
| `commit.go`                            | `src/backup/commit.ts`                           | `readLiveFacts`, `readRootFacts`, `holdRoot` (exclusive lock, compare, leave WAL, hold), `SOMEONE_ELSE_HOLDS_IT`                                                                                       |
| `restore_unpack.go`                    | `src/backup/restoreUnpack.ts`                    | `extract(fd, dir)`: manifest first, every entry checked against it, room on disk, private files                                                                                                        |
| `restore_validate.go`                  | `src/backup/restoreValidate.ts`                  | `validate`: database shape, catalog, backends, voices, imported models, policy, profiles, and the report                                                                                               |
| `restore_database.go`                  | `src/backup/restoreDatabase.ts`                  | `checkDatabase` (shape, sizes, foreign keys), `settleJournalMode`                                                                                                                                      |
| `restore_compare.go`                   | `src/backup/restoreCompare.ts`                   | keys and users set against the root being replaced; `bringBack`                                                                                                                                        |
| `restore_target.go`                    | `src/backup/restoreTarget.ts`                    | `checkTarget`, `existingAncestor`, `REPLACEABLE`                                                                                                                                                       |
| `secrets.go`, `putback.go`             | `src/backup/secrets.ts`, `putback.ts`            | what is secret, `--exclude-secrets`, `copyDatabase` (two `VACUUM INTO`s), `readRoot`, `unfinishedWrite`; commands to put secrets back                                                                  |
| `issuers.go`, `signin.go`, `grants.go` | `issuers.ts`, `signin.ts`, `grants.ts`           | bindings per issuer, who can sign in, who has which role, each set against this root                                                                                                                   |
| `own_settings.go`                      | `src/backup/ownSettings.ts`                      | what the root does by itself (update check, speech marking)                                                                                                                                            |
| `catalog_report.go`, `profiles_report` | `src/backup/reports.ts`                          | catalog entries a backup brings, download credentials                                                                                                                                                  |
| `options.go`                           | `src/backup/options.ts`                          | the test hooks (`step`, `dirSync`, `link`, `chmod`, `leaveWAL`, busy waits)                                                                                                                            |
| (types)                                | `manifest.ts`, `report.ts`, `errors.ts`, `db.ts` | `Manifest` with Go's JSON names (gojson codecs); `Report`; `Refused`/`BackupError`; the raw SQLite reads                                                                                               |

## Go tests ported (`test/backup/`)

Tests that need a second OS process run `test/backup/process.ts` with `Bun.spawn` (Go re-runs its test binary
for these): a writer killed mid-write, a store left open and told to write, a process asking for the lock, a
restore killed at a step, a command opening the root, a writer arriving during the move. The idle store is
spoken to over two FIFOs with synchronous reads and writes, so a commit's step hook can have it write.

- `backup_test.go`: everything but `TestNoNetworkImports` (Go import parsing) → `backup.test.ts`,
  `refuse.test.ts`, `restore.test.ts`; `TestBackupWhileWriting` → `otherProcess.test.ts`, with the writer in
  another process.
- `putback_test.go`, `refuse_test.go`, `place_test.go` → `putback.test.ts` (all).
- `catalog_report_test.go`, `profiles_report_test.go`, `profile_origins_test.go` → `reports.test.ts` (all).
- `grants_test.go` → `grants.test.ts` (all). `signin_test.go` → `signin.test.ts` (all).
- `own_settings_test.go` → `ownSettings.test.ts` (all, the update checker through `src/upgrade/check.ts`).
- `schema_test.go`, `foreign_keys_test.go` → `database.test.ts` (all).
- `keys_test.go` → `keys.test.ts` (all).
- `commit_test.go` → `commit.test.ts` (all). `TestACommandStartedDuringARestoreIsRefused` and its default-root
  case run `root.open` in another process, which is what `keys list` meets first; the CLI isn't ported here.
- `journal_test.go` → `journal.test.ts` (all). `journal_mode_test.go` → `journalMode.test.ts` (all).
- `wal_test.go` → `wal.test.ts` (all). `wal_other_process_test.go` → `otherProcess.test.ts` (all).
- `busy_test.go`, `busy_bounds_test.go`, `issuers_busy_test.go` → `busy.test.ts` (all;
  `TestMessagesThatNameStopSayWhatItDoes` reads the unit's source lines that aren't comments, where Go reads its
  string literals).
- `running_gateway_test.go` → `runningGateway.test.ts` (all).

## Not ported, and why

- `memory_test.go`: Go allocation limits (`testing.AllocsPerRun`, heap sizes); not meaningful in Bun.
- `reads_test.go`: parses the Go sources' AST to check every failed read is handled; the TS equivalent is the type
  checker plus typed errors.
- `trace_test.go`: Go's OpenTelemetry spans; the port names its spans (`backup.stage`, `backup.commit`,
  `backup.undo`) but this repository's span tests belong to the obs unit.
- `TestNoNetworkImports`: Go import parsing.

## Deliberate differences

- **System SQLite.** Bun on macOS links Apple's SQLite, which Go's modernc build does not match in three ways, each
  handled where it shows:
  - it won't open a database in write-ahead logging read-only when there is no `-shm` (it won't make one).
    `db.ts`'s `openReadOnly` opens such a file read-write; `readRoot` only ever hands it a private copy in that
    state, so an original root is never opened that way.
  - `VACUUM INTO` refuses an existing empty file given as a plain path, and takes it given as a `file:` URI, so
    `copyDatabase` passes `dsn(path, "")`.
  - it is built defensive, so `sqlite_master` can't be written. Only tests do that; `test/backup/helpers.ts` runs
    such statements through the `sqlite3` shell with `.dbconfig defensive off`.
- **Reading an archive.** Go's `gzip.Reader` with `Multistream(false)` and `archive/tar` are replaced by
  `tar.ts`: the gzip header and trailer are parsed by hand around `zlib.createInflateRaw`, so a second member or
  trailing bytes are found as Go finds them ("after its end"). The descriptor is read by hand rather than through
  `fs.createReadStream`, whose `destroy()` closes a descriptor it doesn't own.
- **A crash.** Go's tests panic in a step hook; here a step hook that throws is a defect, which runs only the
  finalizers (lease, lock, held database, staging directory), and the journal stays, as a killed process leaves it.
- **Opening a held database.** Go's `sql.Open` is lazy, so an open that fails shows at the first statement as
  "can't be read now"; the port opens eagerly and gives the same refusal.
- **Opening a backup's database.** For the same reason `checkDatabase` gives an open that fails as Go's first
  statement does: "The database is damaged: ...", the words of `PRAGMA integrity_check`. Only the open is mapped so;
  any other failure (`Store.expectedShape`, say) is returned in its own words, as Go returns it.
- **The Go schema version.** Go scans `go_schema.version` into an `int`, so NULL, text that isn't a decimal integer,
  a fraction or a value outside an int64 is "The database can't be read: ..."; `db.ts`'s `scanInt` does the same,
  in Go's words. A REAL with no fraction (5.0) is accepted, as Go formats it as "5" before parsing.
- **Reading and writing an archive.** `restoreUnpack.ts` and `backup.ts`'s `writeArchive` are Effect code: each
  refusal is a typed `Refused`, and each call into the archive reader or writer is wrapped where it is made
  (`Effect.tryPromise`), with the refusal Go gives at that point. `tar.ts` itself still reports a damaged archive
  by rejecting with an `ArchiveError`. It stands in for Go's `archive/tar` and `compress/gzip`, a library with
  async streams under it, as `node:zlib` is; it is not effectful code of this unit, and nothing reaches a caller
  through it untyped, because every call into it is mapped at the call.
- **Closing the held database.** Go's SQLite deletes whatever journal is at the database's path when the
  restore's held connection closes, even with its database moved away; the system SQLite leaves it once the
  database has moved. The order is the same (the close comes while the restore's journal keeps commands out), so
  `wal.test.ts` shows the close by the lock instead: the moved database takes another connection's lock then.
- **Test hooks.** `Staged.live` is writable, so a test can stand for a root that couldn't be read, as Go's
  tests set `s.live = nil`. `bindingKeys` is exported for `busy.test.ts`.
- Errors: `Refused` (a refusal, in words for a person) and `BackupError` (anything else, with its cause) instead of
  Go's `*Refused` and wrapped errors. `messageOf` gives SQLite's own words for a `SqlError`.

## Not done

- No CLI wiring: `cmd/localbase`'s `backup` and `restore` commands belong to the CLI unit, which calls `create`,
  `stage`, `Staged.commit` and `undo` from `src/backup/backup.ts`.
