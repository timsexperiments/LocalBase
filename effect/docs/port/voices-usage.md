<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: voices-usage

Custom speech voices (`internal/voices`) and hourly usage totals (`internal/usage`). Both write the same rows and
files as Go, through the ported store.

## Ported

| Go                           | Effect                 | Shape                                                                                                                                                                                                                                                                                                               |
| ---------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `voices/audio.go`            | `src/voices/audio.ts`  | `normalizeAudio(bytes): Result<Normalized, VoiceError>` (`{ wav, sampleCount, durationMs }`), `toFixed1`                                                                                                                                                                                                            |
| `voices/voices.go` constants | `src/voices/error.ts`  | `MIN_SECONDS`, `MAX_SECONDS`, `MAX_UPLOAD_BYTES`, `LIMIT`, `SAMPLE_RATE_HZ`, `VoiceError` (`code`, `message`: Go's `*voices.Error`)                                                                                                                                                                                 |
| `voices/voices.go`           | `src/voices/voices.ts` | `CONSENT_STATEMENT(_ID)`, `BUILT_IN`, `ID_PATTERN`, `Voice`, `publicVoice`, `parseName` (a `Result`), `nameKey`, `dir`, `path` (undefined for a bad id), `VoiceStore` / `make(store, root)` with `list`, `get`, `resolve`, `referenceFiles`, `create`, `rename`, `remove`; `VoiceFileError`                         |
| `voices/stamp.go`            | `src/voices/voices.ts` | `stamp(store): Effect<string>` (`"error"` when unreadable)                                                                                                                                                                                                                                                          |
| `usage/usage.go`             | `src/usage/usage.ts`   | `ROUTES`, `canSeeAll`, `canChange`, `Event`, `Recorder.make(store)` with `add`, `flush`, `prune`, `clear(before?)`, `settings()`, `setRetention`, `setRecording`, `start` (scoped), `report(query)`; `parseRange` (a `Result` of `InvalidRange`), `InvalidRetention`, `Query`, `Report` and its parts, `reportJSON` |

`import * as Voices from "../voices/voices.ts"` gives the whole voices package. Nothing outside the unit calls
either module yet; the gateway handlers that do are other units.

## Go tests ported

- `test/voices/voices.test.ts`: `TestNormalizeAudioGolden` (every golden input, rebuilt by a port of `build()` and
  checked against `inputSha256` first), `TestNameRulesGolden`, `TestToFixed1`, `TestStoreLifecycle`,
  `TestStoreLimit`, and `stamp_test.go`'s `TestStamp` (plus `"error"` on a closed store). Added: the creator is
  left out of the public profile and of a profile created with an empty creator (`omitempty`), and the field order.
- `test/usage/usage.test.ts`: every test in `usage_test.go`: flush and merge, pending counted, hourly rows and the
  pinned column list, unknown routes dropped, a failed flush keeping counts and logging `usage.flush-failed`,
  outcomes, recording off/on across a restart, defaults, retention (bounds, read floor, prune, restart), clear,
  clear racing flush, percentile bounds, latency edges, merged hours, groups/series/filters, `ParseRange`,
  `TestImports` (reads the TS sources for network, HTTP, obs and otlp imports and for `fetch`), and the three
  `Start` tests (`usage.prune-failed`, `usage.last-flush-failed`, quiet). Added: the stored histogram text is Go's
  `json.Marshal` of a `map[int]int64` and merges with a row Go wrote; a bad stored retention falls back to 30;
  `reportJSON` against Go's encoding byte for byte; a few more `parseRange` inputs; `canSeeAll`/`canChange`; a waiting
  writer goes before a later reader.

## Deliberate differences

- **Durations are milliseconds** (`durationMs`, `queueWaitMs`, possibly fractional) and times are `Date`s, where Go
  has `time.Duration` and `time.Time`. Totals truncate to whole milliseconds as `Duration.Milliseconds()` does.
- **Time precision.** `parseRange` reads RFC 3339 as Go's `time.Parse` does (one- or two-digit hour, a fraction after
  `.` or `,`, `Z` or `±hh:mm`), but keeps the fraction only to the millisecond. `reportJSON` writes times as Go's
  `time.Time` marshals them (`…:00Z`, trailing fraction zeros trimmed).
- **Report shape.** `report` returns typed values; `reportJSON` produces the object whose `JSON.stringify` is Go's
  bytes (field order, `omitempty` on principal/model/route/name, `null` percentiles). Callers write that.
- **Locks.** Go's `mu` is not needed (JavaScript runs one statement at a time). Go's `io` `RWMutex` is a semaphore
  plus a one-permit turnstile: a report passes through the turnstile and takes one permit; flush/prune/clear hold the
  turnstile while they take all of them. Effect's `Semaphore` lets a smaller later take overtake a larger waiting one,
  so without the turnstile overlapping reports could keep a flush or clear waiting forever; with it, as with
  `RWMutex`, a waiting writer stops new readers. `VoiceStore`'s mutex is a one-permit semaphore.
- **Interrupted create.** Go removes the partial and the reference file whenever the write or the INSERT fails, a
  cancelled context included. `create` runs the file write and the INSERT as one step that is uninterruptible apart
  from the INSERT, with the removal on any failure or interruption of that step, so an interrupted create leaves no
  file without a row.
- **Start** is a scoped effect rather than a function returning `stop`: closing the scope interrupts the loop
  (periodic flushes and prunes are uninterruptible, so one in progress finishes), runs the first prune if the
  loop never got to it, then the last flush. Go's goroutine always prunes before it can see `quit`; this keeps that.
- **The clock** is `Recorder.now` (ms), which tests replace, as Go's tests replace `r.now`. `Recorder.store` is
  public and mutable because the Go tests swap in a closed store; nothing else should.
- **Errors.** Expected failures are typed: `VoiceError` (Go's `*voices.Error`, same codes and messages),
  `VoiceFileError` for file system failures, `InvalidRetention` (Go's message), `InvalidRange` (Go's messages),
  and the store's `SqlError`. `setRetention` also refuses a non-integer.
- **Name rules** use the platform's `normalize("NFC"/"NFKC")`, `toLowerCase`, `\s` and `\p{Cc}\p{Cf}`, which is what
  Go's hand-written versions reproduce; the golden names pass.
- **Logs** go through Effect's logger with the same messages and `event`/`error` annotations; the `error` text is
  the `SqlError`'s message, not modernc's raw text.

## Left undone

- Nothing in the two Go packages. The gateway handlers that serve `/_localbase/usage` and the voice API, the CLI
  commands, and the speech runtime's use of `stamp`/`referenceFiles` belong to their own units.
