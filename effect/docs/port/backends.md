<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: backends

The backend registry, detector and routing (`internal/backends`), and finding, verifying and installing a release of
the binary (`internal/upgrade`).

## Ported

| Go                                    | Effect                       | Shape                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backends/definition.go`              | `src/backends/definition.ts` | `SCHEMA`, `ADAPTERS`, `startable`, the records (`Platform`, `Architectures`, `Runtime`, `Memory`, `Launch`, `Definition`), `definition`/`launch` (Go's zero values), the codecs, `marshalDefinition`/`marshalDefinitionIndent`, `decodeDefinition` (Decoder with DisallowUnknownFields), `validate` (Go's text or undefined), `automatic`, `automaticFor`, `supports`, `Registry` (`skipped`, `routing`, `reload`/`reloadSync`, `get`, `all`), `dir`, `load`/`loadSync`, `readCustom`/`readCustomSync`, `add`, `remove`, `BackendError` |
| `backends/detect.go`                  | `src/backends/detect.ts`     | the ratings, `ratingRank`, `plausible`, `Reason`, `Finding` (and codecs), the `CODE_*` reason codes, `assess`, `compareVersions`, `messages`                                                                                                                                                                                                                                                                                                                                                                                            |
| `backends/host.go`                    | `src/backends/host.ts`       | `INSTALLED`/`INSTALLABLE`/`MISSING`, `Host` (`host`, `hostCodec`, `has`, `installOf`, `installLabel`), `ProbeOptions`, `probeAccelerators`, `goArch`, `newHost`, `deviceId`                                                                                                                                                                                                                                                                                                                                                             |
| `backends/routing.go`, `selection.go` | `src/backends/routing.ts`    | `preference`, `Recommendation`, `recommend`, `MODE_AUTO`/`MODE_MANUAL`, `Choice`, `Selection` (and codecs), `resolve`                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `upgrade/upgrade.go`                  | `src/upgrade/upgrade.ts`     | `DEFAULT_API`, `DEFAULT_FILES`, `PREVIOUS_SUFFIX`, `Key`, `RELEASE_KEYS`, `trustedKeys`, `ready`, `GateError`, `verifySignature`, `findChecksum`, `assetBinary`/`assetArchive`, `Source`, `defaultSource`, `allowedURL`, `makeFetch` (Go's `NewClient`), `latest`, `RateLimited`, `fetchBytes`, `compare`, `decideVersion`, `Candidate`, `prepare`, `runVersion`, `Ops`, `apply`, `rollback`, `ApplyError`, `SmokeFailed`, `UpgradeError`                                                                                               |
| `upgrade/upgrade.go` (archives)       | `src/upgrade/archive.ts`     | `extractTarGz`, `extractZip`, `archiveName`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `upgrade/check.go`                    | `src/upgrade/check.ts`       | `Checker` (`enabled`, `setEnabled`, `read`, `checkIfDue`, `start`), `State`/`stateCodec`, the `update.*` setting keys                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `upgrade/decide.go`, `replace.go`     | `src/upgrade/decide.ts`      | `classifyGateway`, `parseActivity` (plus `readActivity`, which reads a response's body as Go's does), `waitIdle`, `versionForAudit`, `applyOutcome`, `checkReplaceable`                                                                                                                                                                                                                                                                                                                                                                 |
| `upgrade/testkey_on.go`, `_off.go`    | `src/upgrade/testkey.ts`     | `extraKeys`, `extraKeysOf`, `builtWithTestKey`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

`src/models/gojson.ts` (models unit) gained what definitions need: a `float64` codec, `parseFirst`/`decode`
(json.Decoder: the first value only, "EOF" and "unexpected EOF") and the `disallowUnknownFields` option.

The built-in definitions and `routing.json` are imported from `internal/backends` by path, so they stay the single
source.

## Go tests ported

All of them.

- `test/backends/backends.test.ts`: every test in `backends_test.go`.
- `test/backends/golden.test.ts` with `backends.golden.json`, written by the Go build: `json.MarshalIndent` of every
  built-in, `ReadCustom` for 15 files (syntax, type, unknown-field and validation errors, and `json.Marshal` of what
  decoded), and `json.Marshal` of `Resolve` for four models, hosts and choices. It was generated by a throwaway
  `zz_golden_test.go` in `internal/backends` (not committed); regenerate it the same way when the definitions change.
- `test/backends/host.test.ts`: no Go tests exist for the probes; these cover Metal, CUDA, Vulkan, the device id
  sources and `newHost`/`installLabel`.
- `test/upgrade/upgrade.test.ts`: `upgrade_test.go`, `testkey_off_test.go`, `testkey_on_test.go`.
- `test/upgrade/check.test.ts`: `check_test.go`, against a real store.
- `test/upgrade/decide.test.ts`: `decide_test.go`, `replace_test.go`.
- `test/upgrade/archive.test.ts`: PAX and GNU long names, old-style regular files, zip modes, CRC, sizes and data
  descriptors, and which tar errors carry "the archive could not be read" (no Go counterpart; Go gets these from
  `archive/tar` and `archive/zip`). The expected results were checked against Go's `extractTarGz`/`extractZip`
  run on the same bytes.

## Deliberate differences

- **Errors** are typed: `BackendError`, `UpgradeError`, `GateError`, `RateLimited`, `ApplyError` (with `rolledBack`,
  which is Go's `Result`), `SmokeFailed`. Messages are Go's. `validate`, `verifySignature`, `findChecksum`,
  `classifyGateway` and `parseActivity` return the error instead of failing, as they are pure.
- **ReadCustom** returns only the error when a file decodes but does not validate (Go also returns the definition).
- **Load** of the built-ins: they ship with the build, so a broken one is a defect (thrown once) instead of an error
  returned by every `Load`.
- **Registry** has no lock: JavaScript runs one thing at a time. `Recommend`, `Resolve` and `Preference` are plain
  functions taking the registry. Inspections are a `Map` keyed by variant id.
- **Ops** for `apply`/`rollback` are Effects, not functions; an Effect runs anew each time it is used.
- **The test key**: Go's `localbase_testkey` tag and `-X` become `bun build --define LOCALBASE_TEST_KEY='"id:base64"'`
  (`'""'` for a tagged build with no key). A build without the define trusts `RELEASE_KEYS` only.
- **HTTP**: direct requests go through node:http(s), which sends `Host` and `Connection` besides the headers asked for
  (Go's client sends no `Connection`), and no `Accept-Encoding`. A request through a configured proxy uses Bun's
  fetch, which adds `Accept-Encoding`. A failed request reads `Get "<url>": <reason>` with Node's reason rather than
  Go's dial error text; a timed-out check says `context deadline exceeded` as Go does.
- **Archives**: tar is read as a stream (ustar prefix, PAX `path`/`size`, GNU `L`, base-256 sizes, checksum), zip by
  its central directory without zip64 support (a release archive is far below 4 GiB). The zip entry is checked as
  `archive/zip`'s checksumReader does (size, then a data descriptor's CRC or a non-zero directory CRC). As in Go,
  only header-phase errors carry "the archive could not be read:"; errors while the binary is written come back
  bare. Truncated input is Go's `unexpected EOF`, but other reader texts are Node's zlib or this reader's, not
  `archive/tar`'s or `compress/flate`'s (zlib does not report Go's byte offsets).
- **gzip read-ahead**: Node's gunzip decompresses ahead of the tar reader and checks the gzip trailer, which Go's tar
  never reaches. An archive whose deflate data or trailer is damaged past the binary's bytes can fail here where Go
  succeeds. The archive is checked against the signed sha256 first, so only a broken signed release could show it.
- **ArchiveError** is a `Data.TaggedError`, thrown inside `archive.ts`'s Promise code (Node streams). `prepare`
  runs that code under `Effect.tryPromise` and maps every throw to an `UpgradeError`, so nothing is thrown from
  effectful code.
- **Cleanup** never replaces an outcome: removing the candidate, the archive and a failed prepare's work directory
  drop their errors, as Go drops `os.RemoveAll`'s and `os.Remove`'s. The archive file's close error counts only
  when the download went well, as in Go.
- **allowedURL** decides on Go's reading of the URL (control characters, userinfo and host characters that
  `url.Parse` refuses are refused) and also on WHATWG's reading, which is what is fetched. Both must allow it, so
  input such as `http://evil.com\@127.0.0.1/` (Go: invalid userinfo; WHATWG: host evil.com) is refused.
- **The daily check** runs as a fiber forked into the caller's scope (`start`); closing the scope stops it. Its
  `firstWait` and `tick` are Durations.
- **RFC 1123 times** in the rate-limit message use the zone's short name from `Intl` (`GMT+1` where Go may print a
  numeric zone or an abbreviation).
- **Device id**: `LOCALBASE_DEVICE_ID` is read through `Config`; the probes take the platform from options in tests.

## Left undone

- Nothing in the unit's Go code. Callers (library, runtime, gateway admin routes, the `backends` and `upgrade` CLI
  commands, backup's definition checks) belong to other units.
