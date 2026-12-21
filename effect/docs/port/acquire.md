<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: acquire

Model imports (`internal/acquire`) and the command line's audit records (`internal/audit`).

## Ported

| Go                                                | Effect                                     | Shape                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `acquire/profiles.go`                             | `src/acquire/profiles.ts`                  | `Profile`, `PublicProfile`/`publicProfile`, `check` (pure: normalized profile or Go's error text), `validate` (Effect, HF_ENDPOINT now), `allows`, `sets`, `Profiles` (`get`, `invalidError`, `problems`, `firstInvalid`, `warnings`), `readProfiles`, `loadProfiles`, `saveProfile`, `removeProfile`, `hfTokenOrigins`, `hfOwnOrigin`, `origin`, `hfEndpoint`, `redactUrl`, `Redactor`, `redactorFor`, `HF_PROFILE_ID`, `AcquireError`  |
| `acquire/client.go`                               | `src/acquire/client.ts`                    | `makeClient` (credentials per hop by its own origin, Go's redirect rules), `guardedHop` (netguard's checks, proxy or guarded dial, extra CA), `newClient`, `scopedHeaders`, `redirectPolicy` (`DowngradeError`, `RedirectLimitError`), `RequestError` (Go's `*url.Error` text), `redactErr`, `refusal`, `RefusedError`, the `CODE_*` codes and messages, `importPolicy`, `extraRoots`                                                    |
| `acquire/resolve.go`                              | `src/acquire/resolve.ts`, `resolveText.ts` | `resolve(rootDir, Request)` (Hugging Face API at an immutable commit, direct URLs, local files and split sets, the root's own database refused by identity), `Request`; pure helpers `deriveId`, `roleFor`, `refused`, `parseHfUrl`, `pathEscape` (url.PathEscape), `escapePath`, `dispositionFilename` (mime.ParseMediaType's filename, RFC 2231 included)                                                                              |
| (records)                                         | `src/acquire/plan.ts`                      | `Plan`/`plan`, `PlannedFile`/`plannedFile`, `Warning`, `Progress`/`progress`, `planJson`/`marshalPlan` and `marshalProgress` (json.Marshal's bytes through `models/gojson`), `importedDir`, `stagingDir`, the warning codes and texts                                                                                                                                                                                                    |
| `acquire/fetch.go`                                | `src/acquire/fetch.ts`                     | `fetchPlan` (Go's `Fetch`), `Fetched.publish`, `importPlan` (Go's `Import`), `download` (resume with If-Range validators kept beside the partial), `fetchPinned`, `fileSha256`, `HashMismatchError`, `NOTE_*`, `validatorPath`, `writeValidator`                                                                                                                                                                                         |
| `acquire/limits.go`                               | `src/acquire/limits.ts`                    | `checkSpace`, `Budget`/`budgetFor`, `pruneStaging`, `removeStaging`, `IMPORT_DEADLINE_MS`, `STAGING_MAX_AGE_MS`, the size constants and `CODE_*` codes                                                                                                                                                                                                                                                                                   |
| (package API)                                     | `src/acquire/acquire.ts`                   | re-exports what the rest of the app uses                                                                                                                                                                                                                                                                                                                                                                                                 |
| `audit/audit.go`, `events.go`, `temporary_key.go` | `src/audit/audit.ts`                       | `Log` (`record`, `upgrade`, `service`, `change`, `keyChange`, `outcome`, `withResult`, `policyApplied`, `localLinkIssued`, `localSessionsRevoked`, `localSessionRevoked`, `sessionsRevoked`, `backendChanged`, `backendRegistered`, `backendRemoved`, `backupCreated`, `backupRestored`, `temporaryKey`), `make`, `failureClass`, `Actor`/`cliActor`, `Event`, `localSessionsRevokedEvent`, `backendChangedEvent`, `Restored`, `Outcome` |
| `audit/sessions.go`                               | `src/audit/sessions.ts`                    | `unendedSessions`                                                                                                                                                                                                                                                                                                                                                                                                                        |

## Go tests ported

All of them, as Bun tests against fake servers on loopback ports (`Bun.serve`, and `node:http` where a handler
must break its connection).

- `test/acquire/acquire.test.ts`: `acquire_test.go` (Hugging Face import, direct URL import, resume and local,
  RedactURL, token CDN scope, downgrade, hostile headers through a URL and a local path, public addresses only,
  redirect to private, no contact before confirmation, local paths need the opt-in, parser tricks),
  `pickle_test.go`, `own_database_test.go` (every sidecar, symlink, hard link, relative path, split sets, the same
  name elsewhere, another root's database).
- `test/acquire/download.test.ts`: `integrity_test.go` (fetchPinned checks what is there and says when it fetches
  again; resume across a changed object with and without an ETag; a server that ignores If-Range; pinned resume;
  told once), `stall_test.go`, `limits_test.go` (all twelve).
- `test/acquire/profiles.test.ts`: `profile_rules_test.go` (the 25 host cases, HF_ENDPOINT at load, origins left
  out and logged with `acquire.profile-origin-ignored`, escaped and short messages, invalid profiles kept out of use,
  add/remove on the file as written, reserved headers, where the token goes), `profile_authorization_test.go`.
- `test/audit/audit.test.ts`: `audit_test.go`, `events_test.go` (each event against the line its call wrote),
  `sessions_test.go`, `shared_lines_golden_test.go` (against Go's `testdata/shared_audit_lines.golden`),
  `temporary_key_test.go`.
- `test/acquire/goparity.test.ts` (no Go file): where the Go build leans on its standard library and Node's
  differs, each expected value taken from Go 1.26: `mime.ParseMediaType`'s filename (`filename*` and continuations
  override `filename`, equal duplicates allowed, a continuation without part 0 ignored), `RedactURL` through
  `url.URL.String` (path escaping, ForceQuery's lone `?`, host escaping), `strings.ToLower` (U+0130), `shardRe`'s
  `.` and newlines, `filepath.Ext` on a leading-dot local file, the `*os.LinkError` text, and `os.RemoveAll` failing
  in `PruneStaging` (ignored) and `RemoveStaging` (returned).

## Deliberate differences

- **Effects**: everything that touches the network, the disk or the environment is an Effect; interrupting an
  import aborts its request and closes its files (Go's context). Expected failures are typed: `AcquireError`
  (Go's plain errors, same text), `RefusedError`, `HashMismatchError`, `FileSystemError`/`UnsafeFileError`, and
  netguard's `BlockedError`. `Plan.available` returns an Effect.
- **Names**: `Fetch` is `fetchPlan` and `Import` is `importPlan` (the global `fetch` and the keyword).
  `Fetched.publish` is an Effect getter. `Profile.Validate` is `validate` (Effect) over the pure `check`, which
  returns the normalized profile rather than normalizing in place.
- **HTTP client**: Go's `http.Client` with `scopedTransport` and `CheckRedirect` is `makeClient`, which follows
  redirects itself so each hop gets only its own origin's credentials and the downgrade rule; a hop is netguard's
  guarded dial (or the configured proxy) with `idle.idleFetch` on it. Go's `ResponseHeaderTimeout` (60 s) for
  the resolve requests is an idle limit of 60 s on the answer and each body read. The final URL Go reads from
  `resp.Request.URL` is returned beside the response. A hop's origin is the WHATWG URL's, which drops a default
  port Go would keep (`https://x:443`).
- **LOCALBASE_DOWNLOAD_CA_FILE**: the PEM is added to Node's root certificates on the https agent (and on Bun's
  fetch when a proxy is used); a file without a certificate is ignored, as Go's `AppendCertsFromPEM` failing is.
- **Logging**: Go's `Request.Log` is gone: what the huggingface profile names and can't is logged with
  `Effect.logWarning` (event `acquire.profile-origin-ignored`), so the caller's logger decides where it goes.
- **Request**: optional fields; `maxFiles` (Go's unexported test seam) is a field.
- **audit.Log**: attributes are `[key, value]` pairs rather than Go's alternating list. Methods return Effects
  (writing is synchronous inside, as in Go). The test seam `openSink` is a constructor argument. A failure class
  comes from the errno in the error's cause chain.
- **audit.TemporaryKey** takes the store's `SqlClient` and returns `{ key, raw, end }`, `end` an Effect.
- **Go's standard library by hand**: `dispositionFilename` is `mime.ParseMediaType` (`mediaTypeParams`),
  `redactUrl` writes the URL as `url.URL.String` does (with `obs/goUrl.ts`'s `toStringWithoutUser`, which also needed
  the raw path and `OmitHost` on `GoUrl`), and names lowercase with `goLower` (`strings.ToLower`'s one code point
  for one), so the planned filename, the display URL (part of the staging directory's hash and the model's
  `source.url`) and derived ids match the Go build's.
- **Errors**: `removeStaging` fails with a `FileSystemError` where Go returns `os.RemoveAll`'s error; `pruneStaging`
  ignores it as Go does. A failed publish says `publishing the files failed: rename <staging> <dest>: <errno text>`
  as Go's `*os.LinkError` does; the errno text is libuv's, with Go's wording for the codes where they differ
  (`EXDEV`, `EISDIR`, `EBUSY`); a code outside that list may read slightly differently from Go's.
- **JSON**: the profile file and the Hugging Face API answer decode with `models/gojson` (case-insensitive keys,
  Go's type errors); a Hugging Face answer with trailing data decodes its first value, as `json.Decoder` does.

## Left undone

- Nothing in the two packages. Callers (`internal/library` import jobs, `internal/web` import routes,
  `cmd/localbase` import/profile/audit commands) are other units.
