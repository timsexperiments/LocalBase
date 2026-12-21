<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: video

Local video generation jobs (`internal/video`): the job manager, the stable-diffusion.cpp video client, the AVI to
MP4 converter and a failed job's error code.

**Status: the package is complete.** Building the manager for the gateway (`internal/gatewayrun/video.go`:
`LOCALBASE_FFMPEG` or `ensureBinary(…, "ffmpeg")`, the `video.unavailable` and `video.job-containment-failed` log
lines) and the `/v1/videos` routes belong to the gatewayrun and gateway-infer units.

## Ported

| Go            | Effect                  | Shape                                                                                                                                                                                                                                                                                                                                         |
| ------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `jobs.go`     | `src/video/jobs.ts`     | `Manager` (`make`, `start`, `get`, `artifact`, `cancel`, `delete`, `activeJobs`, `shutdown`, `cancelActive`, `failActiveForMemoryPressure`), the types `State`, `Job`, `Artifact`, `Media`, `BackendJob`, `Backend`, `Admission`, `Acquire`, `Options`; the defaults (64 MiB per job, 256 MiB in all, 20 terminal jobs, 15 min TTL, 1 s poll) |
| `sdclient.go` | `src/video/sdclient.ts` | `Client` (`make`, `submit`, `get`, `maxResponse`, `maxMedia`), `backendInput`, `containerSignature`, `decodeStdBase64`                                                                                                                                                                                                                        |
| `convert.go`  | `src/video/convert.ts`  | `Converter` (`make`, `prepare`), `ffmpegArgs`, `ProgressReader`/`readProgress`                                                                                                                                                                                                                                                                |
| `failure.go`  | `src/video/failure.ts`  | `FREE_MEMORY_HINT`, `failureError`, `memoryMessage`                                                                                                                                                                                                                                                                                           |
| errors        | `src/video/errors.ts`   | `ArtifactLimitError` (ErrArtifactLimit with its `: per job` / `: prepared, per job` / `: aggregate` suffix), `BackendFailedError` (ErrBackendFailed), `VideoBusyError` (ErrBusy), `ClientError` (code, message, status), `VideoError` (every other Go `errors.New` text, transport and file errors)                                           |

## Shape of the port

- Each job runs on its own fiber. Go's mutex has no counterpart: every state change is one synchronous step, so
  what Go checks under the lock holds between yields. The job's context is a Deferred; cancelling it interrupts
  whatever the job waits on (admission, `ready`, the backend, the converter, the poll sleep), as Go's ctx does.
- `start` answers `{ job, terminal }`; `terminal` waits for the terminal snapshot (Go's channel).
- `terminate` keeps Go's order: cancel, wait for admission to settle, the supervised `stop`, wait for an artifact
  being persisted, then remove the artifact file and finish. A failed stop leaves the job running and every
  caller waiting on that attempt fails with the stop's error. The leader runs uninterruptibly, so an aborted
  request cannot leave a half-terminated job.
- `cancel` answers `{ job, error }` (Go's `(Job, bool, error)`), `undefined` for not found.
- Times are epoch milliseconds; `terminalAt` is `undefined` where Go has the zero time; `artifact` is `undefined`
  where Go has the zero `Artifact`.
- `start` forks the runner and the deadline with `Effect.forkDetach`: they outlive the request, as Go's goroutine
  and timer do, but keep the caller's services (logger, tracer, log annotations). `onContainmentFailure` returns
  an Effect and runs on those fibers, so the gateway's `video.job-containment-failed` line goes through its own
  logger, and the `video.submit`/`video.get`/`video.convert` spans join the request's trace.
- The video-jobs root's `chmod` error is ignored, as Go ignores `os.Chmod`'s.
- The converter takes `ChildProcessSpawner` when made, runs ffmpeg in its own process group and kills the group
  (SIGKILL) when interrupted or past its deadline; the temporary directory goes when the scope closes. The
  environment is passed on unchanged, as Go's `exec.Command` does.
- In the converter, as in Go, a progress read error or a failed wait (ffmpeg killed by a signal included) fails with
  "Video conversion failed or produced incomplete frames.", never the platform's text.
- The client sends requests through localhttp's `nodeRequest`: Bun's fetch would send loopback traffic to an
  `HTTP_PROXY`, which Go's client never does for 127.0.0.1 or ::1. A redirect fails as Go's `CheckRedirect` makes
  it fail: Go's `http.Client` puts the `Location` value (not the request URL) in the `url.Error`, so the text is
  `Get "<Location>": redirect refused`, quoted as `%q` does. A 3xx with no or an empty `Location` is returned as
  it is, so it fails as `backend_request_failed`. Integers in the envelope (`created`, `fps`, `frame_count`) must
  fit in an int64, as Go's `x == float64(int64(x))` requires (values at or above 2^63 are refused, as on amd64). The request body is Go's `json.Marshal` of the map (sorted keys, HTML
  escaping, `obs/json.marshalSorted`). The envelope is decoded with `models/gojson` (case-insensitive struct
  fields, Go's type errors) and the media as Go's `map[string]any`.
- The base URL is matched textually rather than with WHATWG `URL`, which would turn `127.1` or `0x7f.0.0.1` into
  127.0.0.1 where Go refuses them.

## Tests

| Go                                                       | Bun                                                                                 |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `jobs_test.go` (all 6)                                   | `test/video/jobs.test.ts`                                                           |
| `terminate_result_test.go` (1)                           | `test/video/jobs.test.ts`                                                           |
| gateway `infer/video_test.go` projections' error objects | `test/video/failure.test.ts` (against `internal/gateway/infer/testdata/video.json`) |
| gateway `memory_refusal_test.go` video lines             | `test/video/failure.test.ts`                                                        |

Added, as the Go package has no tests of its own for them (the gateway's video e2e covers them with a real
backend and ffmpeg): the client (base URL rule, envelope and media checks, limits, redirect, request body,
case-insensitive envelope fields), the converter (input check, progress reader, a stand-in ffmpeg for success,
missing frames, non-zero exit, killed by a signal, missing `progress=end`, short and wrong-format output, the deadline), and a few
manager paths (backend failed and cancelled, mismatched ID, unavailable admission, prepare, delete, a failed
deadline stop reported, the caller's services on the job fibers, a cancel during admission).

## Deliberate differences

- Admission: Go passes the job's ctx to `acquire(ctx)` and keeps whatever it returns, even after a cancel. Here
  `acquire` is an Effect that a cancel interrupts (there is no ctx to pass); the manager then waits for it and
  keeps an `Admission` it had already returned, so `finish` releases it. Effect replaces the value of an effect
  that is interrupted as it completes, so `acquire` must be interrupt-safe: interrupted, it leaves nothing
  admitted. The runtime's `ServiceManager.acquire` is (an interrupted waiter's lease is released); the gateway
  unit's wrapper around it must keep that property (assign the lease and build the `Admission` without a yield
  in between).
- A `Location` that Go's `url.Parse` refuses gives Go's `failed to parse Location header …` there; here it is
  reported as `redirect refused`. Header values cannot carry the bytes that make `url.Parse` fail in practice
  (control characters), apart from a malformed `%` escape or port.

- Go's encoding/json folds a few non-ASCII letters (the Kelvin sign, long s) onto `k` and `s` when matching
  envelope fields; `models/gojson` folds with `toLowerCase`. No backend sends such keys.

## Left undone

Nothing in `internal/video`. Its callers (`internal/gatewayrun/video.go`, the `/v1/videos` routes, the admin
records' `ActiveJobs` and the pressure monitor's `failVideo` hook) are wired by their own units.
