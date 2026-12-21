<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: obs

`internal/obs` (the structured event log, its reader, OTLP settings, root file checks) and `internal/cli` (the
command framework). `src/observability/*` moved to `src/obs/` (`Metrics.ts` unchanged, `Telemetry.ts` rewritten);
`Server.ts`, `http/Routes.ts`, `inference/Chat.ts`, `runtime/Admission.ts` and `runtime/LlamaServer.ts` only
changed their imports.

## Ported

| Go                             | Effect                         | Shape                                                                                                                                                                                                                                                                        |
| ------------------------------ | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `obs/event.go`                 | `src/obs/event.ts`             | `boundedText`, `stripAnsi`, `attribute`, `redact`, `canonicalRoute`, `safeRequestId`, `categoryFor`, `eventName`, `componentName`, the limits and route lists                                                                                                                |
| `obs/jsonl.go` (Sink)          | `src/obs/sink.ts`              | `Sink` (`openSync`, `writeLine`, `writeAudit`, `auditErr`, `outages`, `close`, `mirror`), `openSink` (Effect), `LogOutage`, `describeOutage`, `reason`, `goRename` (os.Rename)                                                                                               |
| `obs/jsonl.go` (Handler)       | `src/obs/handler.ts`           | `Handler` (`handle`, `log`, `withAttrs`, `hooks.export`), `buildEvent`, `Group` (slog.Group), `LOCAL_ONLY`, `LevelDebug/Info/Warn/Error`, `severity`                                                                                                                         |
| (Go's json.Marshal)            | `src/obs/json.ts`              | `marshal` (struct order), `marshalSorted` (map order), `marshalGo` + `goStruct` (plain object = map, marked object = struct): HTML escapes, lone surrogates as U+FFFD                                                                                                        |
| `obs/schema.go`, `obs/read.go` | `src/obs/schema.ts`, `read.ts` | `validEvent`, `parseEvent`, `Filters`, `matches`, `logPaths`, `snapshot` (Effect), `follow(root, filters, emit)` (Effect, runs until interrupted), `human`, `goFixed1` (fmt `%.1f`)                                                                                          |
| `obs/diagnostics.go`           | `src/obs/diagnostics.ts`       | `diagnosticsEvent(raw)`: `Result` of a plain object in TS key order                                                                                                                                                                                                          |
| `obs/otlpconfig.go`            | `src/obs/otlpconfig.ts`        | `validateEndpoint`, `sanitizedEndpoint`, `signalEndpoint`, `parseHeaders` (`Result`, `HeaderError`), `goTrimSpace`                                                                                                                                                           |
| `obs/otelresolve.go`           | `src/obs/otelresolve.ts`       | `resolveOtel(endpoint, headers, percent, getenv)` (`Result`, `OtelConfigError`), `OTEL_ENVIRONMENT_NAMES`, `jsNumber`                                                                                                                                                        |
| (Go's net/url)                 | `src/obs/goUrl.ts`             | `parse` (url.Parse), `pathUnescapeBytes`, `port`, `whatwgHost`: endpoints are judged as Go judges them, not as WHATWG URL rewrites them                                                                                                                                      |
| `obs/rootfiles.go`             | `src/obs/rootfiles.ts`         | Effects: `checkRootFiles`, `recordStartRefusal`, `startRefusal`, `clearStartRefusal`, `logStartRefusal`; `decodeStartRefusal` (json.Unmarshal into the struct)                                                                                                               |
| `obs/stderr.go`                | `src/obs/stderr.ts`            | `boundServiceStderr` (Effect), `inspectServiceStderr`, `stderrPaths`, `MAX_SERVICE_STDERR`                                                                                                                                                                                   |
| `obs/sampler.go`               | `src/obs/sampler.ts`           | `Sampler(everyMs, burst)`: `allow`, `flush`, `drain` (times in ms)                                                                                                                                                                                                           |
| `cli/cli.go`                   | `src/cli/cli.ts`               | `App` (`run(args)`: `Effect<exitCode, never, R>`, `help`), `Command<R>` (run returns an Effect), `Ctx` (`string`, `has`, `strings`, `bool`, `optBool`, `int`, `info`/`error`/`out`, `streaming`, `line`), `InputError`, `inputf`, `ReasonedError`, `splitList`, `sortedKeys` |
| `cli/printable.go`             | `src/cli/printable.ts`         | `Lines`, `TextError`, `shownValue`, `shown`, `shownMessage`, `errorText`, `findError` (errors.As over `cause`/`err`)                                                                                                                                                         |

### events.jsonl from the Effect build

`Telemetry.layer(settings, { level, eventsToStderr })` opens `<root>/logs/events.jsonl` through `EventLog.layer` (a scoped `Sink`) and replaces
the default logger with `eventLogger`. Every Effect log becomes one schema-2 line, byte for byte what Go's handler
writes for the same attributes: keys sorted, `<>&` escaped, the same redaction, limits, categories, route names,
rotation (10 MiB, `events.1..5.jsonl` through `events.rotating.jsonl`), 0600 files in a 0700 directory, `audit.*`
events copied to `audit.jsonl` with its overrun and stderr spill, and the same complaints on stderr. The temporary
`effect-events.jsonl` is gone.

How an Effect log maps to Go's slog record:

- annotations are the attributes, in order (`event`, `category`, `component`, `runtime`, `request_id`, `error`,
  `error_type` are the top-level fields, as in Go);
- `http.method`, `http.path`, `http.status`, `http.durationMs` annotations (what `http/Routes.ts` writes) form the
  `http` group, as Go's `slog.Group("http", …)`; an `http` annotation holding an object works too, and any other
  plain-object annotation is a group whose attributes are read one by one;
- with no `event` annotation, a message that is itself an event name (`runtime.ready`, as the older slice code logs)
  is also the event name;
- an `Error` among the message parts, else a failure in the log's cause, is `error` unless one is annotated;
- `trace` names the current span only when OTLP is on and the span is sampled (Go correlates only recorded spans);
- the level is `level` (Go's `opts.LogLevel`, an slog level, default Info): the handler drops what is below it,
  and the layer sets Effect's minimum log level to match, so `--log-level debug` writes Debug events.

A foreground gateway (no `LOCALBASE_SERVICE_TOKEN`) prints the same JSON lines on stderr, as Go's `serve` does,
instead of the previous logfmt console, unless `eventsToStderr` is false (Go's `EventsToStderr: !--json`; the serve
port passes it). `test/gateway.test.ts` read `reason=switch` and `pid=…` from that console;
it now reads `"reason":"switch"` and `"pid":…`.

## Go tests ported

All of `internal/obs` and `internal/cli`, as Bun tests under `test/obs/` and `test/cli/`:

- `logs_char_test.go` (rotation, five archives, reopen, oversized line, concurrent writers, mirror, stderr bound,
  inspect), `jsonl_failure_test.go` (all 15), `audit_sink_test.go` (4), `audit_err_test.go` (4),
  `rootfiles_test.go` (6), `diagnostics_test.go` (golden `testdata/events.json` by path, metric attributes),
  `diagnostics_identity_test.go` (2), `otelresolve_test.go` (golden `testdata/otelconfig.json` by path),
  `sampler_test.go` (2).
- `cli_test.go` (5), `context_test.go`, `explain_test.go`, `printable_test.go` (2 + envelope), `stream_error_test.go`.
- New: the line a handler writes against a literal Go-format line, Effect logs through `eventLogger` (fields,
  redaction, http group, audit copy, trace correlation), `follow` across a rotation, help layout, Go's URL edge cases.

Not ported as such:

- `TestSinkConcurrentWrites` runs interleaved async writers: writes are synchronous in one thread, so the goroutine
  race it guards against can't happen here. It still checks nothing is lost or doubled across a rotation.
- `TestCtxContextIsTheApps` checks that a command sees the services of the fiber running the App (there is no
  `context.Context`); the "Ctx made by hand has Background" case has no counterpart.
- The `named type` case of `TestInfoAndErrorEscapeValuesOnly` (a Go named string type) has none either.

## Deliberate differences

- **Synchronous writes.** The sink uses `node:fs` synchronous calls (`openOwnedRegularSync`, `writeSync`,
  `fstatSync`, `renameSync`), as Go's writer is synchronous under a mutex: a line is in the file when the log call
  returns and nothing is lost at shutdown. `safefile.ts` gained one export, `openOwnedRegularSync` (the existing
  private function), for this.
- **`OsFile`** wraps a descriptor so a closed file is never a reused fd (Go's `*os.File` guarantees this).
- **Error reasons**: an errno is given Go's syscall text for the platform (`EISDIR` is `is a directory`, not
  libuv's `illegal operation on a directory`); an unknown code falls back to cutting Node's message. Renames go
  through `goRename`, which refuses a directory destination with EEXIST (`file exists`) as os.Rename does, before
  the kernel says EISDIR or ENOTEMPTY. An `UnsafeFileError` gives its problem.
- **CLI on Effect, not `effect/unstable/cli`.** The framework reproduces Go's parsing (globals anywhere, `--no-x`,
  `IDArg`, `--` handling), envelopes (`{"data":…,"ok":true}`, sorted as Go's map; `Ctx.line` and envelope data go through `marshalGo`: a
  plain object is a `map[string]any` and its keys are sorted, an object wrapped in `goStruct(…)` or a class instance
  is a struct and keeps its key order), exit codes and help layout
  exactly, which `effect/unstable/cli` would not. A command's `run` is an Effect, so it composes with services.
  `Info`/`Error`/`Out` are tagged templates (`` c.info`Saved ${path}` ``): values are escaped, the template's text
  isn't, which is Go's "values escaped, format not" without a printf. `%v` of arrays and records follows Go
  (`[a b]`, `map[k:v]`, `<nil>`).
- **`Ctx.int`** is an Effect failing with `InputError`; `optBool` returns `undefined` when absent. It accepts what
  `strconv.Atoi(strings.TrimSpace(…))` accepts (any int64; a BOM is not space). Past 2^53 the number comes back
  rounded, which only a caller's range check sees.
- **OTLP**: the existing `Otlp.layer` export stays (traces, logs, metrics). Go exports its own event lines as OTLP
  logs and skips `localbase.local_only` events; Effect's OTLP logger exports Effect's log records and does not skip
  them (nothing in this build logs one yet). `Handler.hooks.export` is there for an exporter that wants Go's lines.
- **`resolveOtel`** is ported and tested but `config/GatewayConfig.ts` (unit conf) still resolves OTLP settings its
  own way; it should call `resolveOtel` when conf is ported.
- **`diagnosticsEvent`** returns a `Result`; `jsjson.Object` is a plain object (attribute keys never look like
  array indices, so insertion order holds).
- **Reading**: an `http.status` or `schemaVersion` that Go can't decode into an int (`200.0`, `2e2`) fails the
  line, using `JSON.parse`'s source text. `since` compares at millisecond precision, and a timestamp with a day
  its month lacks (`2024-02-30`) fails it, as time.Parse does. `human` prints the duration as fmt's `%.1f`
  (ties to even, never exponent form).
- **start-refusal.json** is decoded as json.Unmarshal into the struct (null is an empty record, a non-string
  field fails it, keys match case-insensitively). One edge differs: keys that differ only in case (`path`,
  `Path`) are applied in the order of their first appearance, as `JSON.parse` keeps them, where Go applies
  every occurrence in file order. Only the gateway writes the file.
- **Regexes**: RE2's ASCII `\s` is spelled out; case-insensitive patterns use the `u` flag so case folding
  (`K` for `k`) matches RE2. `\b` under `iu` treats `ſ`/`K` as word characters, which RE2 does not: an edge no
  real log line hits.

## Left undone

- The callers: `cmd/localbase` (`logs`, `doctor`, `serve` start-refusal checks, `--log-level`), `audit`,
  `diagnostics` bundles and the gateway's `CheckRootFiles`/`BoundServiceStderr` at start belong to their units;
  everything they call is here.
- The older slice code logs camelCase annotations (`promptTokens`, `durationMs`), which Go's key rules lowercase
  and, for `prompttokens`, redact. Their units should log Go's snake_case keys.
- `Server.ts` logs `gateway.starting` before the event log layer exists, so that line still goes to Effect's
  default console logger (gateway unit).

## Review fixes

All eleven review findings were real and are fixed, each with a test against Go's output (checked with a Go
program): fmt `%.1f` in `human`, an int `schemaVersion`, impossible dates under `--since`, Go's errno texts and
os.Rename's EEXIST, no stderr mirror under `serve --json`, the gateway log level (handler and Effect's minimum),
opaque OTLP endpoints (`http:foo` stays `http:foo`), userinfo escapes (`http://a%zz@host` is `Invalid URL`),
start-refusal.json decoding, sorted map keys in CLI JSON, and `Ctx.int` as Atoi.
