<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: httpx

`internal/gateway/httpx` (the gateway's HTTP helpers) and `internal/gateway/browser` (the browser access
layer), plus the chat slice's `src/http`, which moved into the new layout. The server span now takes its
parent from otlp's `extract`, which the otlp unit left over.

## Ported

| Go                                                                                   | Effect                            | Shape                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------ | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `errors.go`, `json.go` (413), `notconfigured.go`, `upstream.go`, `lookup.go`         | `src/gateway/httpx/errors.ts`     | `ApiError` (was `src/http/ApiError.ts`) and its constructors, plus `routeDisabled`, `notConfigured`, `upstreamFailure`, `requestTimedOut`, `badRequest`; `unauthorizedHere`/`forbiddenHere`/`lookupFailure` (a failed credential lookup is the 503); `json`, `jsonResponse`, `toWebResponse` |
| `errors.go` `RuntimeError`                                                           | `src/runtime/events.ts`           | `runtimeApiError`, already ported by the runtime unit; not duplicated                                                                                                                                                                                                                        |
| `json.go`, `typename.go`                                                             | `src/gateway/httpx/json.ts`       | `MAX_REQUEST_BYTES`, `readBounded`, `decodeBody` (Decode then More), `readJSON`, `typeName`                                                                                                                                                                                                  |
| `management.go`                                                                      | `src/gateway/httpx/management.ts` | `MANAGEMENT_MESSAGES`, `managementError`, `managementErrorMessage`, `noStore`, `MAX_MANAGEMENT_BODY`, `readManagement` (fails with `ManagementBodyError`), `managementFailureResponse`, `strictDecode` (auth's `godecode`), `onlyFields`                                                     |
| `multipart.go`, `form.go`, `filetype.go`                                             | `src/gateway/httpx/multipart.ts`  | `MAX_FORM_PARTS`, `readMultipart` (Go's `mime/multipart` and `textproto` rules, re-implemented), `FormPart`                                                                                                                                                                                  |
| (Go's `mime`)                                                                        | `src/gateway/httpx/mediatype.ts`  | `parseMediaType` (RFC 2045/2231), `typeByExtension` (Go's built-in table, then `globs2` or every `mime.types`, as Go loads them), `fileTypeOf`                                                                                                                                               |
| `limits.go`                                                                          | `src/gateway/httpx/limits.ts`     | `Limits` (ms), `DEFAULT_LIMITS`, `withDefaults`, `WRITE_PIECE`, `serveOptions` (Bun's `idleTimeout`), `BodyGuard`, `guardBody`, `drainRefused`                                                                                                                                               |
| `recorder.go`, `usage.go`, `principal.go` `SetAuth`, `limits.go` `MarkAuthenticated` | `src/gateway/httpx/recorder.ts`   | `Recorder` over a `Conn`, `CurrentRecorder`, `noteFrom`, `setAuth`, `markAuthenticated`, `errorKindOf`, `streamConn` (a `Conn` whose answer is a web stream Bun sends)                                                                                                                       |
| `principal.go`, `browser.go`                                                         | `src/gateway/httpx/principal.ts`  | `CurrentPrincipal`, `BrowserPrincipal`, `principalFrom`                                                                                                                                                                                                                                      |
| `hooks.go`, `unchanged.go`                                                           | `hooks.ts`, `unchanged.ts`        | `CurrentRunHooks`, `withRunHooks`, `queue`/`admit`/`finish`; `withChangeNote`, `unchanged`                                                                                                                                                                                                   |
| `instance.go`, `readproblems.go`, `timing.go`, `utf16.go`, `audio.go`                | same names                        | `instanceTokenMatches`, `readProblemsJSON`, `milliseconds`, `round2`, `utf16Length`, `AUDIO_TRUNCATED_HEADER`, `NOTE_AUDIO_TRUNCATED`                                                                                                                                                        |
| `browser/browser.go`                                                                 | `src/gateway/browser/browser.ts`  | `Access` (`uiAccess`, `principal`, `forwardAsBrowser`, `denyPerson`, `loginHelp`), `Options`                                                                                                                                                                                                 |
| `browser/browser.go` (paths)                                                         | `src/gateway/browser/paths.ts`    | `isUIAccessPath`, `isRunEvents`, `forwardedQuery`, `pathOf` (Go's unescaped `URL.Path`), `escapePath`                                                                                                                                                                                        |
| `browser/local.go`                                                                   | `src/gateway/browser/local.ts`    | `LoginPages`, `LocalLimit`, `LOCAL_REDEEM_FAILURES`, `localPrincipal`, `localOnce`, `localUIAccess`, `localSessionsAPI`                                                                                                                                                                      |
| (server glue)                                                                        | `src/gateway/browser/request.ts`  | `fromWeb`: an `AuthRequest` from a web `Request`, its peer and its listener                                                                                                                                                                                                                  |
| `src/http/Routes.ts`                                                                 | `src/gateway/routes.ts`           | moved as it was, apart from the server span below                                                                                                                                                                                                                                            |

`src/gateway/httpx/gojson.ts` holds what Go's `encoding/json` does that `JSON.parse` and `TextDecoder` don't: a
leading byte order mark is kept in the text (so it is refused, as Go refuses it, by `readJSON`, `readManagement`,
`strictDecode`, `onlyFields`, `errorKindOf` and the local sessions API, and kept in multipart values), and a value
nested deeper than 10000 is refused.

A body read that fails while the request's signal is aborted (Bun aborts it when the client's connection closes)
is Go's `r.Context().Err() != nil`: `readJSON` answers 499 with no body (`clientClosed`, which `toResponse` and
`toWebResponse` send bodiless, as Go's bare `WriteHeader(499)`), `readManagement` 499 `request_aborted`. Any other
failed read is the 400.

`errorKindOf` reads the envelope as `json.Unmarshal` into Go's struct does: members in order, duplicates included,
a later exact or case-folded match overwriting an earlier one and merging into the error struct already there,
`null` clearing it, and a value of the wrong type (or a number a float64 cannot hold) failing the whole read.

Request-scoped Go context values are `Context.Reference`s (`CurrentRecorder`, `CurrentRunHooks`, the change note,
`CurrentPrincipal`, `BrowserPrincipal`), as the auth unit did for `LookupState`.

### Inbound trace context

`RequestMiddleware` now starts the server span itself (`<METHOD> <route>`, kind server, `http.request.method` and
`http.route`, then `localbase.request_id`, `http.response.status_code`, `localbase.http.response.duration_ms`, and
a failed status for 5xx), parented by `otlp/trace.extract(headers)`: a traceparent Go refuses (version `ff`,
version `00` with extra fields, zero ids) starts a new trace, and `tracestate` is carried. Effect's own HTTP tracer
is turned off (`NoEffectServerSpans`, `HttpMiddleware.TracerDisabledWhen`), so there is one server span per
request, and it no longer carries Effect's `url.*`, header and `client.address` attributes, which Go does not set.

## Go tests ported

All of them:

- `recorder_test.go` (7 tests), `flush_stall_test.go` (2) → `test/gateway/httpx/recorder.test.ts`. The fake
  `deadlineWriter` is a `Conn`. `TestAStreamCutAtAFlushIsA499` runs through `Bun.serve` with `streamConn` and a
  raw client socket that stops reading.
- `multipart_test.go` (4), `multipart_fuzz_test.go`, `filetype_test.go` → `multipart.test.ts`. Go's allocation
  bound becomes a time bound (reading stops at the part limit). The fuzz seeds plus 2000 mutations run as an
  ordinary test.
- `instance_test.go` → `httpx.test.ts`.
- `browser/*_test.go` (7 tests: the loopback rule, the redeem rate limit, forwarding without credentials, the
  admission, unload and usage queries, `isRunEvents`) → `test/gateway/browser/browser.test.ts`, over a real
  socket (`Bun.serve`, `fromWeb`) with a scratch store and the word-per-page `LoginPages`.

Added:

- `multipart.test.ts` "forms read as Go reads them": 55 forms (truncated part headers, quoted-printable parts
  and a byte order mark among them) (`testdata/multipart-cases.json`) and what Go's
  `ReadMultipart` read from them (`testdata/multipart-go.json`, written by `testdata/gomultipart`, which `go`
  ignores as testdata). While porting, 4000 random mutations of these were compared with Go's output too: all
  matched except file names with invalid UTF-8 (below). After the review fixes, 5688 more mutations (with
  quoted-printable and truncation edits) matched Go exactly. Media type parsing, and the system mime tables read from
  fixtures.
- `httpx.test.ts`: the envelope's exact bytes, the 503 of a failed lookup, `readJSON` (Go's More rule,
  413s, the schema message for a non-object, 499 for a client gone mid-body, the byte order mark, the nesting
  limit), management bodies, `strictDecode`, `onlyFields`, `BodyGuard`
  deadlines (pre-auth, stall, total), `drainRefused`, the 408 discard, `Connection: close` on a refusal, the
  request-scoped notes.
- `recorder.test.ts` "error kind": duplicate and case-folded members, merging, `null`, wrong types, overflowing
  numbers, `-0`, the byte order mark and the nesting limit, each checked against Go's `ErrorKind`.
- `browser.test.ts`: signing out, what a local session may reach, the redeem page, no browser sign-in,
  `--no-auth`, the local sessions API (list, revoke, revoke-all, refusals, 405 with `Allow`).
- `test/gateway/routes.test.ts`: the server span's parent, trace state and status; `telemetry.test.ts` checks
  there is exactly one server span end to end.

## Deliberate differences

- **Deadlines.** Bun has no per-connection read or write deadline. `BodyGuard` races each body read against
  Go's deadline (short before authentication, then `uploadStall` per read up to `uploadTotal`) and stops the
  body when it passes. `streamConn` measures a piece as sent when Bun has taken it from the response stream;
  Bun stops taking when the socket is full, so a stalled client fails the write or flush after `writeStall`,
  as in Go. `readHeader` and `maxHeaderBytes` have no Bun option (`serveOptions` sets only `idleTimeout`, which
  Bun caps at 255 s).
- **Answers are values.** Go's `Error` drains the refused body before writing; here `drainRefused` is a
  separate step for the gateway's middleware to run on an error answer (it reports whether to close).
  `readManagement` fails with a typed `ManagementBodyError` (status and code); `managementFailureResponse` is the
  answer Go's `ReadManagement` writes for it. The browser layer answers web `Response`s, like auth.
- **JSON bodies** are parsed with `JSON.parse` after Go's framing rules: numbers are JS numbers (Go keeps
  `json.Number` text), so a number beyond double precision is not passed through digit for digit.
- **Multipart text** is decoded as UTF-8: an invalid byte in a value or file name becomes U+FFFD (a run of them
  may become one, where Go keeps the bytes). File contents are bytes as in Go. A quoted-printable part is decoded
  as `NextPart` decodes it (`decodeQuotedPrintable`, Go's `mime/quotedprintable` reader over its 4096-byte
  `bufio` lines). One edge is approximated: a quoted-printable line of exactly 4096 bytes with no newline at the
  end of a part, which Go reads or refuses depending on how its part reader happens to hand over the last bytes,
  is read. Input that ends inside a part's headers ends the form with the parts read so far, as in Go.
- **Paths**: `pathOf` unescapes `%XX` as Go's `URL.Path` does; a bad escape, which Go's server refuses with a
  400 before any handler, is left as it is. A forwarded request's path is escaped again (`%`, `?`, `#`) so the
  route reads the same path.
- **`r.Pattern`**: Go copies the route the forwarded request reached back to the outer request, for usage, the
  log and the span name. The forwarded request here is a new `AuthRequest`; the gateway decides how it learns
  the route (left for the gateway unit).
- The forwarded request keeps the header names as web `Headers` gives them (lower case).

## Left undone

- **Wiring into the gateway.** `src/gateway/routes.ts` still serves only the chat slice's routes. Nothing yet
  creates a `Recorder`, `BodyGuard` or `streamConn` per request, runs `drainRefused` on refusals, answers a
  discarded request with the 408, or serves `Access.uiAccess` / `localSessionsAPI`. That is `server.go` (begin,
  trace, finish, dispatch) and `routes.go`: the gateway unit.
- `src/inference/Chat.ts` keeps its own `readJsonBody` (a non-object is "Invalid JSON payload.", not the schema
  message); the gateway-infer unit should use `httpx/json.ts`'s `readJSON`.
