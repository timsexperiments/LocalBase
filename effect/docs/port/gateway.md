<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: gateway

`internal/gateway` (the route table, `ServeHTTP`, credentials, audit, the request log, usage counting, `Call`,
runs ownership, imported tasks, OpenAPI) and `internal/diagnostics`, plus `src/Server.ts` (gatewayrun's
composition) and `src/gateway/routes.ts`.

## Ported

| Go                                                                         | Effect                           | Shape                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `net/http` `ServeMux`                                                      | `src/gateway/mux.ts`             | Go 1.22 patterns (`{name}`, `{name...}`, `{$}`, methods, host-less), most-specific wins, cleaned-path 301 redirects, trailing-slash redirects; CONNECT paths are not cleaned, as in Go                                                                                                                                                                                                                                                                                                                                                     |
| `routes.go`, `usage_count.go` (labels), `noauth.go`                        | `src/gateway/table.ts`           | `API_ROUTES`, `UI_ROUTES`, `routeSpecs`, `usageRoutes`, `allowedUIRoute`, `modelRoutePermission`, `routeLabel`, `quietRoute`, `noAuthAPIPath`, `noAuthRefusal`                                                                                                                                                                                                                                                                                                                                                                             |
| `audit.go`, `audit_routes.go`                                              | `src/gateway/audit.ts`           | `audited`, `auditedRoute`, `auditedModelRoute`, the describers, `ChangeLimiter` (burst 20, every 60 s, 5 named actors), `auditActorLabel`                                                                                                                                                                                                                                                                                                                                                                                                  |
| `server.go`, `authn.go`, `call.go`, `requestlog.go`, `runs_owner.go`, etc. | `src/gateway/server.ts`          | `Server.make`: the handler table, `resolveCredential`/`principal`/`localCLI`/`guard`, the `ServeHTTP` pipeline (begin, trace, refuseEarly, dispatch, finish), the request log and anonymous sampler, usage recording, `call`, runs, `close` in Go's order                                                                                                                                                                                                                                                                                  |
| (connections)                                                              | `src/gateway/conn.ts`            | `nodeConn` (a node `ServerResponse`), `bufferConn` (for `Call`), `pipeConn` (runs), `WriteTimeout`                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `http.Server`                                                              | `src/gateway/listener.ts`        | `listen`: a `node:net` listener behind `netlimit.limitConnections`, handing sockets to `node:http`; header/keep-alive timeouts and header size from `Limits`; CONNECT; the 400 for malformed requests; `shutdown(ms)` waits for active requests                                                                                                                                                                                                                                                                                            |
| `openapi.go`, `openapi.json`                                               | `server.ts` `openAPI`            | the Go `openapi.json` imported as text, the version substituted, ETag the first 16 bytes of its SHA-256                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| (Prometheus)                                                               | `src/gateway/routes.ts`          | `routeLabel` re-exported, `METRICS_PATTERN`, `metrics` (the Effect metrics registry); `/metrics` is guarded by `system:read` and is GET/HEAD only. It is an Effect addition, so the OpenAPI coverage test exempts it                                                                                                                                                                                                                                                                                                                       |
| `cmd/localbase` gatewayrun `serve`                                         | `src/Server.ts`                  | the root refusal, `CheckRootFiles` and the start-refusal note, the service stderr bound, `TightenPermissions`, the serve-initialization lease, the root lock, backend sweep, library, LLM (with `selectionKey` and the `--install-missing` installer), media (host and port flags, the port block), video jobs, browser access, UI, usage, update checker, connection limits under the open file limit, no-auth listener, feed scheduler, pressure monitor, the `Reporter`, and the shutdown finalizer (drain 9 s, kill 12 s, exit 13.5 s) |
| (getrlimit)                                                                | `src/gateway/filelimit.ts`       | `openFileLimit`: `getrlimit(RLIMIT_NOFILE)` through `bun:ffi` (darwin and linux), undefined elsewhere                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `internal/diagnostics`                                                     | `src/diagnostics/diagnostics.ts` | `collect`, `databaseProblem`, `diagnosticManagerState`, `outputPath`, `writeArchive` (a ZIP written by hand: deflate level 6, CRC-32 from `zlib`, 0600 in a 0700 parent)                                                                                                                                                                                                                                                                                                                                                                   |

## Decisions

- Bun's `Bun.serve` can't keep the raw request target, refuse a body before it is read, count body bytes,
  serve CONNECT, or cap connections per IP. The gateway is served by `node:http` on a `node:net` server instead.
  The Effect `HttpServerRequest` is built with `fromWeb(...).modify({ url, remoteAddress })` so handlers see the
  raw target, as Go's `r.RequestURI` and `r.URL.EscapedPath()`.
- Each exchange runs in one `Effect.scoped`; a `Route` is `Effect<HttpServerResponse, never, HttpServerRequest |
Scope>`. The exchange (peer, local address, TLS, the matched pattern, the abort signal) is `CurrentExchange`.
- A handler that dies is Go's recovered panic: `http.panic` is logged, then a 503 `Gateway` answer, or the
  connection is cut if the answer has started (so a streamed body breaks, as Go's `ErrAbortHandler`).
- The server span is skipped for `/app/strip`, as otlp asked; its parent comes from `extract`.
- `obs` `Telemetry.layer` gets the `--log-level` and the `--json` choice (`eventsToStderr`) from `main.ts`, which
  also gained `--max-connections`, `--max-connections-per-ip`, `--install-missing`, `--allow-root`,
  `--bypass-memory-check`, `--run-memory-limit-mib`, `--runs-memory-limit-mib`, and `--stt`/`--no-stt`,
  `--<media>-host` and `--<media>-port` for stt, tts, image and video. A port out of range is bad input (exit 2).
- `main.ts` prints Go's `serveReporter` output (`LocalBase gateway listening on …` and the first-run link, or the
  `started` and `stopped` JSON lines under `--json`), and a failed run as `Error: …` with exit 2 for `BadInput`
  (the root refusal, a `--no-auth` refusal, a bad flag) and 1 otherwise. The full CLI envelope is the cmd unit's.
- The root refusal comes before the root is opened; `CheckRootFiles` and the service stderr bound come before the
  event log opens (`Server.layer` runs them before `Telemetry.layer` is built).
- Bun's `node:http` enforces neither `headersTimeout` nor `keepAliveTimeout`, so the listener keeps its own
  read-header timer (from accept to the first request) and idle timer (after each answer) per connection.
- `Expect: 100-continue` is handled through `checkContinue`: the `100 Continue` goes out when a handler first
  reads the body, as Go's `expectContinueReader`, so a refusal is sent without asking for the body.
- A connection closed with its body unread is half-closed and destroyed 500 ms later (Go's `closeWriteAndWait`),
  so the reset can't lose the answer.
- Bun's `ServerResponse` hands every write to the socket at once and reports it drained, so the write deadline
  (`nodeConn`) waits on the socket's own `drain`; otherwise a client that stopped reading never hit it.
- A request node can't read is answered as net/http answers it: headers over the limit (`HPE_HEADER_OVERFLOW`) are
  `431 Request Header Fields Too Large`, anything else `400 Bad Request`, each with Go's plain-text body.
- A client that goes away interrupts its exchange (`raceFirst` with the abort signal): that is how an Effect
  handler learns of it, where Go cancels `r.Context()`, and it is what cancels a proxied inference request.
  Go never stops a handler, though, so a change through an audited route (`audited`, `auditedRoute`) runs
  uninterruptibly, to its audit line: a key, access or token change can't be made without its event. Admin
  handlers don't stream, and a body read is bounded by the body deadline, so these always end.
- The host of a request is the one its target names when the target is absolute-form (`GET http://host/…`) or
  CONNECT's authority form, and the Host header otherwise, as net/http's `readRequest` sets `r.Host`
  (`targetHost` in the listener). The no-auth refusal, the local CLI rule and the same-origin check read it.
- `serve`: usage's flush and prune loop lives in the run's scope, so its last flush runs after the stop has
  drained the requests and jobs it counts (Go's deferred `stopUsage`). A feed check in flight finishes before the
  stop goes on (Go's `<-feedDone`). The first-run sign-in link is audited (`audit.local-login-issued`) whenever
  one was issued, even when recording that it was shown failed. `memory_gb` comes from the host provider's
  capacity, as Go's. `gateway.started` carries `commit`; `gateway.stopping` names the signal as Go's
  `os.Signal` does (`interrupt`, `terminated`), read by a listener put ahead of the runtime's own; the stop
  deadline's `gateway.stop-abandoned` and `gateway.stop-deadline` go to the event log. A running-configuration
  override that fails logs `config.override-failed`.
- `http.panic`'s `error` is the panic's value as `slog.AnyValue(v).String()` gives it: an error's message.
- `diagnostics`: `DiagnosticsError` is a `Data.TaggedError`, and `outputPath` returns a `Result` (Go's
  `OutputPath` returns an error) rather than throwing.

## Changes to other units

- `src/runtime/llm.ts`, `src/runtime/service.ts`: `selectionKey` is `(modelId) => Effect<string>` (it was
  synchronous, and `Library.selectionKey` reads the store), so the gateway can pass the library's.
- `src/gateway/httpx/limits.ts` (`BodyGuard`): an `onRead` hook (counted reads, for tests and the request log),
  `isDraining` (reads made while draining a refused body aren't counted, Go's `fromRejectionDrain`), and
  `stream()` is made with `highWaterMark: 0` so a body is never read before a handler asks for it.
- `src/gateway/routes.ts` lost `RequestMiddleware`, `Lifecycle`, `NoEffectServerSpans` and `RoutesLayer`, which
  the pipeline in `server.ts` replaces.

## Tests

`test/gateway/gatewaytest.ts` builds a whole gateway on a temporary root and an ephemeral port (`newGateway`), and
`raw` sends a request byte for byte. Ported from Go:

- `method_matrix_test.go` against Go's own goldens (`internal/gateway/testdata/method_matrix*.golden`), all three
  callers;
- `route_matrix_test.go` (route classes, anonymous matrix in both modes, method overrides, model existence, a key
  with no permission, path tricks, upgrade headers, conditional requests, the instance token);
- the usage-label, registered-table, telemetry-name, logged-by-name and UI-oracle tests (`table.test.ts`);
- `noauth_test.go`, `options_test.go`, the logging-order and panic tests (`serve.test.ts`);
- the server-span tests (`test/gateway/routes.test.ts`);
- OpenAPI coverage and serving, the anonymous log sampler (8);
- `audit_routes_test.go`: every route classified, the change limiter, a few actors named, a flood that doesn't hide
  key and access changes, an odd target never logged;
- `internal/diagnostics` (archive safety, database problems, busy reason, output path, manager state, manifest);
- `usage_test.go`, all of it (no content stored, transcription included, no identity, outcomes row by row, scopes,
  clearing, the instance token, changes, audit, the browser route, nothing in OTLP, a UI call through `/app/api`
  counted once; the video count in `video_e2e.test.ts`);
- `credential_lookup_test.go`, all of it, the local-gateway cases with the word pages as `loginPages`;
- `audit_refused_test.go`, `audit_unchanged_test.go`, and `shared_audit_lines_golden_test.go` against Go's golden;
- `limits_test.go` (unsent bodies, prompt refusals, the refused-upload cap, keep-alive after a small refusal,
  100-continue, slow and stalled uploads, the 408 everywhere, a client that leaves is a 499, the upload total,
  long streams, authenticating after the body, a drain that trickles, the browser-session, page and no-auth upload
  budgets, the default limits);
- `write_stall_test.go`, all of it (test-only routes go straight on `server.mux`, and the video start calls
  `recordUsage`, which is public here);
- `runs_test.go`'s whole-gateway cases (a chat client that leaves cancels upstream, a run outlives its readers,
  the run routes through `/app/api`) and `errors_test.go`'s end-to-end memory refusals (422 and 503);
- `video_e2e_test.go` (a job's life, rejections) and `model_too_large_test.go`'s video job;
- `gateway_test.go`'s inference cases (validation, model kinds, structured output, normalization, context
  overflow, the tool gate, embeddings, systemone);
- `answers.test.ts`: `batch_overflow`, `embeddings_refusal`, `noauth_principal`, `serve_requestid`,
  `instance_token` (a scan of `src/gateway` for a direct comparison), `model_context`, `model_route_permission`,
  `error_attrs`, `overrides`, `emergency`, `fresh_root`, `stream_char`, `runs_e2e` (without Go's OpenAPI
  response check), `lifecycle` (stopRuns, close, close again);
- `serve_span_test.go`, `serve_trace_test.go` (`routes.test.ts`, with a forwarded request's span);
- `crash_test.go` (LLM, image, speech, transcription), `speech_truncation_test.go` (through the production log
  pipeline: a `Handler` over a `Sink` as `logger`), `relay_bounds_test.go`, `retryable_test.go`,
  `model_too_large_test.go`, `unload_race_test.go` (`runtimes.test.ts`), `remote_media_test.go`;
- `database_lock_test.go`: another process (`lockasker.ts`, `bun:sqlite`) asks for the exclusive lock after every
  route and page, and after each refused import of the database's own files; the API walk runs with `HF_ENDPOINT`
  on a local server that has nothing, so no route reaches the network;
- `openapi_codes_test.go`: the ErrorCode list against the TS source (`code: "x"`, a hand-written body, a
  comparison with a code) and the docs, and the routes' own words against the list;
- `backend_audit_test.go`, `profile_log_test.go`, `connect_snippets_test.go` (`imports_gateway.test.ts`);
- `internal/gatewayrun`: the root refusal, the root-file check, connection caps (`TestSavedConnLimit`), the
  first-run link rule (`test/Server.test.ts`).

`newGateway` also takes `fake` (the LLM over the Go fake backend, with the chat, embedding and decision models
installed), `host`, `countUsage`, `withLibrary`, `configure` (given the root, store, catalog and memory
controller) and `logger` (another logger, for requests and for what the gateway logs outside them). The gateway
it returns carries its `memory` controller. `test/gateway/server/media.ts` adds a media runtime (speech, image or
transcription) on the fake backend: `mediaGateway`.

Porting these found and fixed: an in-process `call` never fed the audit's body copy (an audited change made through
it logged nothing); a client gone before any answer was logged and counted as 200, not 499; and the three Bun
behaviours above (header and idle deadlines, 100-continue, the write deadline). Headers over the limit were a 400,
not net/http's 431.

## Left

- Go tests not ported: `gateway_test.go`'s `TestWritersLeftNamesWhatHoldsTheDatabase` (it checks Go's
  `database/sql` pool and goroutine stacks, which have no counterpart over one `bun:sqlite` connection);
  `retryable_test.go`'s `TestTheImportLookupKeepsToItsContext` (Go's context; an Effect lookup is interrupted
  with its fiber); `lifecycle_test.go`'s goroutine-leak check itself (the janitor is a fiber of the gateway's
  scope). `runs_e2e_test.go` checks the run's fields but not against the OpenAPI response schema, which has no TS
  checker yet.
- The `diagnostics` command belongs to the cmd unit and isn't wired; `src/diagnostics` is ready for it. Likewise
  serve's `--stt-path` and `--<media>-model-file` flags, and the full CLI error envelope.
- `LlmManager`, `LlmRuntime` and `Inference.layer` are no longer used by `Server.ts`; whoever owns them can remove
  them.
