<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: install

Model downloads (`internal/install`), the user service (`internal/service`) and the CLI's client of a root's
gateway (`internal/instance`).

## Ported

| Go                                                      | Effect                     | Shape                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `install/install.go`, `stat_*.go`                       | `src/install/install.ts`   | `model(spec, dir, options)`, `Event`, `Options`, `freeBytes`, `verify`/`verifyWith`, `sha256File`, `download`, `checkFraming`, `downloadError`, `withModelLock` (Go's `lockModel`), `withCacheLock`, `Identity`                                                                   |
| `install/reason.go`                                     | `src/install/reason.ts`    | `reason(err)`, `reasonOfCause(cause)`, the `REASON_*` constants, `HTTPStatusError`, `IntegrityError`, `TruncatedError`, `DiskSpaceError`, `MessageError`, plus `InstallError`, `RequestError`, `BodyReadError`, `InterruptedError`                                                |
| `install/byid.go`                                       | `src/install/byid.ts`      | `byId(deps, id, report?)`, `ByIdDeps`, `ByIdRefusal`, `InstallFailed`, `currentHfToken`                                                                                                                                                                                           |
| `service/service.go` (identity, manifest), `_render.go` | `src/service/service.ts`   | `metadataFor`, `Manifest`, `manifestPath`, `readManifest`, `installedInvocation`, `otelEnvironment`, `fingerprint`, `resolveInvocation`, `Definition`, `newDefinition`, `writeDefinition`; re-exports render.ts and the errors                                                    |
| `service/service_launchd.go`, `service_systemd.go`      | `src/service/render.ts`    | `renderLaunchd` (Effect: canonical stderr root) / `renderLaunchdWith`, `renderSystemd`, `quoteSystemd`, `escapeSystemdPath`, `parseLaunchctl`, `parseLaunchdEnabled`, `domain`, `target`, `Metadata`, `Invocation`                                                                |
| `service/service.go` (Manager), `service_control.go`    | `src/service/manager.ts`   | `Manager` (`make` with the platform's `ChildProcessSpawner`, `new Manager(runner)` for tests; `start`, `restartWithin`, `stop`, `stopWithin`, `remove`, `waitReady`, `inspect`, `observe`), `systemRunner`, `waitStopped`, `hasEvidence`, `refuseDefaultRootInTest`, `executable` |
| `service/service_status.go`                             | `src/service/status.ts`    | `verifiedOwnerState`, `readHealth`, `answersReady`, `healthOK`, `Status`, `Gateway`, `Inspection`                                                                                                                                                                                 |
| `instance/instance.go`                                  | `src/instance/instance.ts` | `dial(root)` → `{ client, state, detail }`, `Client` (`get`, `post`, `base`, `owner`), `Answer` (`status`, `body`, `decode`), `encodeQuery`, `DEFAULT_TIMEOUT_MS`, `MAX_ANSWER`, `AnswerTooLargeError`, `CallError`                                                               |

Callers: none yet. The CLI commands (`install`, `service`, `status`, `stop`, ...) and the gateway's model management
belong to the cmd and gateway units.

## Go tests ported

- `test/install/download.test.ts`: all of `download_char_test.go` (installs and verifies, checksum mismatch, short
  body resumes, 5 bad resumes, HTML error page, 7 on-disk states, many artifacts, token only to Hugging Face,
  RequiredBytes, refusals before downloading, a resume across a changed object (2), a truncated file that can't
  move), `guard_test.go`, `symlink_test.go`; plus the events' fields.
- `test/install/identity.test.ts`: all of `identity_test.go` (no second hash after publish or for a complete partial,
  a rewrite in place still caught, the 3 publish-window cases); plus the cache file byte for byte as Go's
  `MarshalIndent` writes it, and a cache Go would refuse being read as empty.
- `test/install/reason.test.ts`: all of `reason_test.go` (21 reasons through a real download, refused, the gated
  message, edges) and `stall_test.go`.
- `test/install/misc.test.ts`: `byid_test.go` (2), `cache_lock_path_test.go` (4 names), `lock_test.go`; plus the cache
  lock's exclusivity and `currentHfToken`.
- `test/service/service.test.ts`: `service_test.go` (3), `units_test.go` (against `internal/service/testdata/units.json`),
  `stderr_prepare_test.go`, `default_root_test.go`, `remove_test.go` (4), `wait_stopped_test.go`,
  `local_client_test.go` (2); plus manifest decoding, the written definition and manifest, and an inspect of a
  foreground gateway.
- `test/instance/instance.test.ts`: all 8 of `instance_test.go`, plus `encodeQuery`.

Go re-runs its test binary with HTTP_PROXY set for the proxy tests; here that is `test/service/probe.ts`, run with
`bun` in a child process (both the service and the instance proxy tests use it). Bun's own fetch does go through such
a proxy, so the tests can fail.

## Deliberate differences

- **Cancellation.** Go's `context` is Effect interruption. An interrupted install reports a `failed` event whose
  `err` is `InterruptedError` (reason `interrupted`); `reasonOfCause` classifies a whole `Cause`. Go's context
  deadline is `Options.timeoutMs`: the install then fails with a `Cause.TimeoutError` (`context deadline exceeded`,
  reason `timeout`), and so does its `failed` event, as Go's carries `ctx.Err()`. An `Effect.timeout` put around
  the install interrupts it from outside, so its returned error says `timeout` but the `failed` event says
  `interrupted`: interruption can't tell who stopped it. Callers that report progress pass `timeoutMs`.
  `withModelLock` waits interruptibly, as `lockModel` gives up when its context ends.
- **Disk space message.** The sizes are fmt's `%.2f` (`goFixed2`: a tie rounds to even, which `toFixed` doesn't).
- **HTTP.** `Options.fetch` replaces Go's `*http.Client` (netguard's fetch by default, always wrapped in idle's
  limit). Failures before an answer are `RequestError`, failures reading the body `BodyReadError`; `reason`
  looks through `cause`/`err`/`error` chains for Go's cases (errno ENOSPC/EDQUOT, a timeout in any form: idle's
  stall, a `TimeoutError` abort, ETIMEDOUT; network errnos). A local `FileSystemError` is `unknown`, as Go's
  `*os.PathError`. The status text in `HTTP <code> <text>` is node's status message.
- **Errors** are typed. Messages are Go's; file system errors carry Node's text (`EACCES: permission denied, rename
...`), except the service removal messages, which give Go's errno text for any errno (`permission denied`, through
  obs's table). The removal is `os.Remove`'s: unlink, then rmdir, so an empty directory goes too. `IntegrityError` and
  `MessageError` expose `err` as a `TextError`, as Go's `Unwrap` gives the CLI one.
- **Hashing** streams the file asynchronously (Go blocks a goroutine; here a blocking hash would stall the gateway),
  and stops when interrupted.
- **Checksum cache.** Read as Go's `json.Unmarshal` reads it into its struct (case-insensitive keys; any value of the
  wrong type empties it). `dev` and `ino` are JSON numbers: above 2^53 they lose precision on reading and writing, so
  an entry written here for such a file costs the Go build one extra hash. The lock is `bun:sqlite` on
  `.checksums.json.lock.db` with `busy_timeout = 0` and `BEGIN EXCLUSIVE` retried every 25 ms for 10 s, as Go's.
- **Service commands** run through Effect's `ChildProcessSpawner` (`Manager.make`), each bounded by 10 s.
- **Invocation.** A compiled binary is its own program, as in Go. Run from source, the program is `bun` and the entry
  script is the first argument, so a service installed from source runs the same code.
- **Test detection.** Go's `testing.Testing()` is a main module named as `bun test` names test files (`*.test.*`,
  `*_test.*`, `*.spec.*`, `*_spec.*`). `NODE_ENV` does not count: a user's shell may hold `NODE_ENV=test`, and a
  real run is never refused.
- **instance.** Go's context deadline is `CallOptions.timeoutMs`, longer or shorter than the 10 s default. An
  `Effect.timeout` around the call can only shorten the limit, since Effect has no deadline a callee can read. Errors
  are Go's: `<Method> "<url>": <cause>` (`*url.Error`) before the answer came, `instance: reading the gateway's
answer: <cause>` while reading it, the cause `context deadline exceeded` at the limit. Other causes are Bun's text. `post` writes the value as Go's `json.Marshal` writes a struct: keys in the order given.
- **Manifest decoding** refuses text after the JSON value, which Go's `Decoder.Decode` ignores.

## Left undone

- Nothing in the unit's Go code. Wiring (the CLI's `install`/`service`/`status`/`stop` commands, the gateway's
  install-on-demand and model management through `byId`) belongs to the cmd and gateway units.
