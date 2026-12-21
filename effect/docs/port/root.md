<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: root

The LocalBase data directory (`internal/root`) and the root operation lease (`internal/lease`).

## Ported

| Go                                   | Effect                             | Shape                                                                                                                                                                                                                                                                    |
| ------------------------------------ | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `internal/lease/operation.go`        | `src/lease/lease.ts`, `record.ts`  | `acquireOperation`, `acquireOperationWith` (test options), `operationScoped`, `withOperation`, `serveInitialization`, `Lease` (`handoff`, `release`), `held`, `running`, `hash`, `coordinationDir`, `OperationBusyError`, `LeaseError`                                   |
| `internal/root/root.go`              | `src/root/root.ts`, `canonical.ts` | `Root` (`db`, `catalogDir`, `logsDir`, `voicesDir`, `runtimesDir`, `modelsDir`, `instance`), `open`, `openForUndo`, `init` (+ `…With` test options), `canonical`, `evalSymlinks`, `resolve`, `defaultRoot`, `isDefault`, `defaultRootNote`, `hash`, `newId`, `RootError` |
| `internal/root/secure.go`            | `src/root/secure.ts`               | `UnsafeRootError`, `writableByOthers`, `shellQuote`, `runAs`, the trust checks (`secure`, `closeDirectory`, `checkBeforeReading`, `checkEntry`)                                                                                                                          |
| `internal/root/lock.go`, `in_use.go` | `src/root/lock.ts`                 | `lock`, `lockAs` (succeed with the release effect), `lockScoped`, `ownerState`, `ownerStateOf`, `clearStale`, `healthURL`, `inUse`, `GatewayLockError`                                                                                                                   |
| `internal/root/restore.go`           | `src/root/restore.ts`              | `RESTORE_JOURNAL_NAME`, `unfinishedRestore`, `restoreRunning`                                                                                                                                                                                                            |
| `internal/root/permissions.go`       | `src/root/permissions.ts`          | `tightenPermissions(dir, fail)`; plain function                                                                                                                                                                                                                          |
| `internal/root/files.go`             | `src/root/files.ts`                | `Options` (sync, uid, owner, chmod, passwd/group/nsswitch), `MARKER_NAME`                                                                                                                                                                                                |
| (pre-existing) `src/config/Root.ts`  | `src/root/paths.ts`                | moved unchanged (`resolveRoot`, `RootPaths`); `config/GatewayConfig.ts` and `test/database.test.ts` import it from there                                                                                                                                                 |

`src/root/root.ts` re-exports everything callers need, so `import * as Root from "../root/root.ts"` is the entry.
Environment variables (`HOME`, `LOCALBASE_ROOT`, `XDG_RUNTIME_DIR`) are read through `Config`, so tests pass a
`ConfigProvider` and never reach the real root or coordination directory.

Checked by hand against the Go build: a root Go initialized opens in Effect and the reverse, the marker has the same
fields in the same order, and a lease either build left behind by an exited process is seen as not held by the other.

## Go tests ported

All of them, as Bun tests:

- `test/lease/lease.test.ts`: `operation_test.go` (lease, wait, reclaim, handoff, claim; release without the
  mutation lock; keeps another lease; retries a failing removal), `operation_busy_test.go` (3),
  `synced_write_test.go` (1). Plus `withOperation`, `held`/`running`, and a claimed lease refusing a handoff.
- `test/root/root.test.ts`: `default_root_test.go` (2), `init_licenses_test.go` (1), `lease_reads_test.go`
  (6 cases), `lock_release_test.go` (3), `options_test.go` (1), `permissions_test.go` (2),
  `restore_running_test.go` (3 cases), `restore_test.go` (1), `synced_write_test.go` (1). Plus canonical
  paths, `resolve`, the protected-directory refusal, the marker's shape and copied-root refusal, the gateway
  lock's other refusals, `healthURL`, and the default-root note on a running restore.
- `test/root/secure.test.ts`: all of `secure_test.go` (every case of the group table, the chmod table, owners,
  planted files, refusal messages).

## Deliberate differences

- **Canonical paths**: Bun's `fs.realpathSync` (and `.native`) return a name's on-disk case on macOS
  (`/users/x` → `/Users/x`), where Go's `filepath.EvalSymlinks` keeps the spelling it was given. The marker
  records the canonical path, so `evalSymlinks` is Go's algorithm ported (lstat and readlink per component).
- **Errors**: Go returns `error`s; here failures are typed: `RootError` (not a root, copied/moved marker,
  nonempty, protected directory, relative path), `UnsafeRootError` (same fields and message as Go's),
  `GatewayLockError`, `LeaseError`, `OperationBusyError` (Go's `errors.Is(err, ErrOperationBusy)`), and safefile's
  `FileSystemError` for a failed system call, whose message is Node's (`EACCES: permission denied, mkdir '…'`)
  rather than Go's (`mkdir …: permission denied`).
- **Marker decoding**: `invalid root marker in …:` is followed by Go's own text for an unknown field and for a
  type error (`json: cannot unmarshal number 1.5 into Go struct field marker.version of type int`, value kinds and
  number text as encoding/json gives them, checked against Go 1.26), but a syntax error carries JavaScriptCore's text. Go's `Decoder.Decode` ignores text after the first JSON value and matches
  keys case-insensitively; `JSON.parse` does neither, so such a hand-edited marker is refused here.
- **Records**: written as Go's `json.Marshal` writes them (field order, `omitempty` fields left out, `<`, `>`, `&`,
  U+2028/9 escaped). A JSON number for an int field is accepted when its text is an int64, as Go's
  `strconv.ParseInt` does (`1.0` and `1e2` are refused); above 2^53 the value loses precision.
- **presence**: `process.kill` refuses a pid outside int32, so the pid is cut to kill(2)'s `pid_t` first, as the
  kernel cuts the int Go passes.
- **runAs**: the account name comes from libc's `getpwuid` through `bun:ffi` (Go's `user.LookupId`); where libc
  can't be loaded it falls back to `'#uid'`, as Go does for an unknown user.
- **Lease release**: `release` is an `Effect<void>` that never fails; the retry Go runs in a goroutine is a
  detached fiber (`Effect.forkDetach`). `remove` and `retry` (ms) stay replaceable for tests, as in Go.
- **Gateway lock**: `lock`/`lockAs` succeed with the release effect (Go returns a `func()`); `lockScoped` ties it to a
  scope. `Root.instance` is Go's `Instance()`.
- **tightenPermissions** walks as `filepath.WalkDir` does (lexical order, a directory changed before it is
  listed, links never followed); the failure passed to `fail` is Node's error.

## Left undone

- Nothing in the unit's Go code. Callers (cmd, gateway, store, service) are other units; they should move from
  `root/paths.ts`'s `resolveRoot` to `Root.resolve` + `Root.open`/`init` when they are ported.
