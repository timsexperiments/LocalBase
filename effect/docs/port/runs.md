<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: runs

`internal/gateway/runs`: detached runs (DESIGN §21), the UI's inference requests that run on the server
independent of any browser connection, with their routes under `/_localbase/runs`.

## Ported

| Go                                                                    | Effect                                        | Shape                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runs.go` (constants, statuses, errors, words)                        | `src/gateway/runs/runs.ts`                    | `TARGETS`, `labelOf`, `CHAT_TARGET`, the limits (`ACTIVE_PER_OWNER`, `MAX_RESULT`, `MAX_BODY`, … in bytes and ms), `CODE_MEMORY_FULL`, `listError`, `noResultError`, `afterTheStop`, `mib`, `memoryFullError` (pure, over the runs' figures)    |
| `writer.go` (`runOutput`, `add`, `snapshot`)                          | `src/gateway/runs/output.ts`                  | `RunOutput`, `addChunk`, `snapshot` (the struct's JSON shape, `goStruct`), `outputFrom` (a checkpoint's output read back)                                                                                                                       |
| `runs.go` `runRecord`, `store.go` (encoding)                          | `src/gateway/runs/record.ts`                  | `RunRecord`, `encodeRecord` (json.Marshal's bytes: field order, omitempty, `<`-style escapes, sorted map keys), `decodeRecord` (refuses what json.Unmarshal would)                                                                              |
| `http.go` `requestModel`                                              | `src/gateway/runs/model.ts`                   | `requestModel`: JSON `model` (any case), or a form's `model` part read with httpx's multipart `Reader` (now exported) part by part, at most `MAX_FORM_PARTS`, 256 bytes of it                                                                   |
| `exec.go` `readRunBody` (chat)                                        | `src/gateway/runs/chatbody.ts`                | `streamingChatBody`: ReadJSON's checks, then the object with `stream` and `stream_options.include_usage` set, written as json.Marshal writes it, each number as the client wrote it (Go's `UseNumber`; `markNumbers`)                           |
| `store.go` (writing)                                                  | `src/gateway/runs/store.ts`, `storeWorker.ts` | `CheckpointStore`: checkpoints written on a worker thread with `writePrivateAtomic`, in order per file, only the newest waiting one; `flush`, `close`                                                                                           |
| `runs.go`, `exec.go`, `writer.go`, `events.go`, `store.go`, `http.go` | `src/gateway/runs/manager.ts`                 | `Manager` (`create`, `finish`, `stop`, `trim`, `dismiss`, `release`, `charge`, `checkpoint`, `sweepStart`, `sweepExpired`, `shutdown`, `activeCount`, `list`, `route`, `events`), `Run`, `RunWriter`, `eventCursor`, `make`, the `Runs` service |

`Options` is Go's: `handler` (the gateway as an Effect HTTP app, `Effect<HttpServerResponse, unknown,
HttpServerRequest>`), `owner` (an Effect read in the request's context: Go's `runOwner`), `dir`, `maxHeld`,
`maxHeldTotal`, `maxDuration` (ms). `make(options)` reads back the previous gateway's checkpoints, starts the
janitor, and shuts the runs down (`CLOSE_RUNS_WAIT`, 1 s) when its scope closes; `Runs.layer(options)` is the
same as a layer. `list` serves `GET /_localbase/runs`; `route` serves `/_localbase/runs/{rest...}`, reading the
rest from the request's path. Both answer `HttpServerResponse`s with Go's bytes (maps' keys sorted, the
encoder's newline, the same headers and envelopes).

Logs are Effect logs with Go's attributes (`event`, `category: run`, `run_id`, `target`, `model_id`, `owner`,
`status`, `request_id`, `reason`, `error_code`, `duration_ms`, `output_bytes`, `events`) and messages, warn for
`run.failed` and `run.interrupted`, written with the services `make` ran with. The span is `localbase.run`
(internal), under the request that created the run, with `localbase.run.id`, `.target`, `.status`, and a failed
status for a failed run.

### How a run's inner request runs

Go hands the gateway a `ResponseWriter` and reads what the handler writes. Here the handler is the Effect
app the gateway is, so its answer is a value: the run takes its status and headers (the body's content type
included), then reads its body (`Uint8Array`, `Stream`, `Raw`, `FormData`) piece by piece into the
`RunWriter`, which does what Go's `runWriter.Write` does with each piece. The inner request is a web
`Request` for the target on a fixed origin (`http://localbase.internal`, as `call.go` uses), with the
caller's `Host` as a header only (Go's `inner.Host`), and the run's signal. Stopping a run aborts it and,
once the handler has reached the queue, interrupts the handler and the reading of its body (Go cancels the
context); the run then finishes as in Go. A run stopped before the queue lets the handler answer as it
would (Go's checks before the queue don't look at the context), and `create` answers that. The run's fiber is detached from the
request that created it, as Go's goroutine runs on `context.WithoutCancel`. The handler gets the run's
`CurrentRunHooks`, the caller as `BrowserPrincipal` (Go's `BrowserPrincipalKey`), and no `CurrentRecorder`
(the gateway's middleware gives the inner request its own, as Go's `ServeHTTP` does).

Go's locks have no counterpart: each change of a run is one synchronous step. Readers of a run's events are
woken after the step that emitted (a microtask), as Go's readers wait for the lock: `finish` emits the status
and the end together, and a reader woken between them saw a finished run without its end.

## Go tests ported

All of `internal/gateway/runs`'s, against `test/gateway/runs/harness.ts` (Go's `stubInner` as an Effect app,
served over a real socket with `Bun.serve`, and `gatewaytest.RunClient`): `FAKE_DELAY_MS` and
`FAKE_CANCEL_LOG` are stub options (`delayMs`, `onCancel`).

- `runs_test.go` (3), `cursor_test.go`, `studio_test.go`, `shutdown_test.go` (2) → `runs.test.ts`. The lock
  test becomes "eventsAfter takes any cursor".
- `limits_test.go` (12, the wait table as `test.each`), `bounds_test.go` (5) → `limits.test.ts`.
- `error_event_test.go` (3), `list_error_test.go` (7) → `errors.test.ts`.
- `toolcalls_test.go` (3; the `-race` one becomes views interleaved with deltas), `lab_test.go`,
  `form_test.go` (2; the allocation bound is a time bound), `fuzz_test.go` (the seeds and 3000 mutations) →
  `output.test.ts`.

Added: `routes.test.ts`, what internal/gateway's `runs_test.go`, `runs_cursor_test.go`, `runs_lab_test.go`,
`runs_max_duration_test.go` and `runs_trace_test.go` check of the manager, with the stub instead of a whole
gateway (resume by `Last-Event-ID` and `?after=`, bad cursors, stop and dismiss, ownership, synchronous
refusals, a restart's snapshot and end, memory pressure, logs without content, the maximum duration, an image
run's result and its cancel, the methods each path takes, the span). `record.test.ts`: a checkpoint's exact
bytes, what `decodeRecord` refuses, and checkpoints as Go writes them (nanoseconds, a zone offset) read back.
Also: the 202's request id, a caller's `Host` that can't steer the inner request (`evil/_localbase/admin?`,
`x#`, `[::1`, `a b`), a chat body's numbers passed through as written (and `chatbody.test.ts`), and the
checkpoint store's order, removal and close (`store.test.ts`). The port of
`TestADeleteOfARunRefusedBeforeTheQueueReturns` checks the 404 and its error code, as Go's does.

## Deliberate differences

- **The request id** is read when the run is queued, as in Go, but from the inner request's span: the
  gateway's middleware puts `localbase.request_id` on its server span before the route runs (Go's sets the
  header first), and the queued hook reads it from the spans of the fiber it runs on, up to the run's own.
  The 202, its checkpoint and `run.started` carry it. A middleware that stopped annotating its span would
  lose it.
- **Checkpoints are written on a worker thread** (`store.ts`), not in the step that asks for one. Go's
  fsync blocks only the run's goroutine; here it would block the one thread every request and stream
  shares (F_FULLFSYNC on macOS, once a second for each of up to 32 streaming runs). So a run can be seen
  to end a moment before its checkpoint is on disk, one thread writes every run's (Go writes them in
  parallel), and of the checkpoints of one file asked for while one is being written only the newest is
  written. Shutdown waits for them along with the runs; closing the manager writes in place what is
  left. The worker is a second entry point of `bun build --compile` (`package.json`'s `build`); if it
  can't start, checkpoints are written in place.
- **Times** are milliseconds: a checkpoint Go wrote with nanoseconds is read to the millisecond, and this
  build writes `RFC3339Nano` in UTC with at most three fraction digits (Go writes the local zone). Either
  build reads the other's.
- **A DELETE whose caller left** answers an empty 200 (Go writes nothing, which is the same on the wire).
- `obs.boundedText`'s URL credential rule is now `redactUrlCredentials`, a linear pass with the pattern's
  matches (checked against the pattern on 20000 random strings): as a backtracking JS regex it took 6 s on a
  backend's 200 KiB error message, which `TestAnOversizedErrorEventHoldsOnlyTheBoundedEnvelope` sends. RE2 is
  linear. The other rules were not audited for adversarial input.

## Left undone

- **Wiring into the gateway** (the gateway unit): building `Runs.layer` with the gateway as `handler`,
  `runOwner` as `owner` (`"local"` under `--no-auth`, else the principal's owner id), `<root>/runs` as `dir`
  and the configured limits; routing `/_localbase/runs` and `/_localbase/runs/{rest...}` (and the UI's
  `/app/api` forwarding, which uses `TARGETS`); `activeCount` for the records routes; `MAX_RESULT` for
  `call.go`; `shutdown` from `StopRuns`. The gateway's middleware should drain a refused body
  (`drainRefused`) for the refusals here, as Go's `httpx.Error` does.
- The gateway-level run tests that need the real /v1 routes (scopes, the queue and admission,
  `TestChatDisconnectCancelsUpstream`, `TestRunSurvivesDisconnect` with the model's snapshot,
  `TestARunRefusedForMemoryEndToEnd`, `TestRunImageEditMultipart`, `TestRunMediaTargetsNotConfigured`,
  `TestRunBrowserRoutes`, the OpenAPI checks) belong to the gateway unit.
