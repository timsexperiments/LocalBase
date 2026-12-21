<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: gatewayrun

`internal/gatewayrun` (`run.go`, `video.go`, `run_lab.go`/`run_nolab.go`): the whole `serve` run, from the root
refusal until the gateway has stopped. The gateway unit had already composed most of it in `src/Server.ts`; this unit
moves it to Go's layout, fixes where it differed from Go, and ports the package's tests.

## Ported

| Go                                   | Effect                         | Shape                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------ | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Run`                                | `src/gatewayrun/run.ts`        | `run(options)`: the root refusal, `Reporter.streaming`, the stop-signal capture, then the `layer` built uninterruptibly and served until interrupted. `layer(options, stopSignal)` is the gateway as a Layer (store open and migrations through `GatewayConfig.layer`, `preflight`, the event log and OTLP through `Telemetry.layer`, then `serve`)                                                                                                                                                                                                                                                                                                                                                                                                |
| `Options`, `MediaOptions`            | `ServeOptions`, `MediaOptions` | the flags (through `GatewayConfig.ServeFlags`), media on/off/host/port, connection caps, install-missing, bypass, run memory limits, the reporter, and the test seams `effectiveUid`, `afterSignals`, `stopStuck`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `Reporter`, `BadInput`               | `Reporter`, `BadInput`         | `streaming` (optional), `started`, `stopped`; `BadInput` is a `Data.TaggedError` that `main.ts` answers with exit 2                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `serve`'s body                       | `serve` in `run.ts`            | root files and the service stderr bound, `TightenPermissions`, catalog diagnostics, the no-auth host check, the `serve-initialize` lease around the root lock, the backend sweep, the GPU probe, the memory controller, the library (accelerator probe, skipped definitions), the LLM with `Gate`, `SelectionKey`, `Activate` (`conf.recordActive`), `Install`, placement, GPU pool and recovery; the stt, tts, image and video services; video jobs; access, browser and magic links; resolver; UI; usage; update checker; `OnReady`'s acknowledgement; `gateway.Server`; the listener with connection caps; the feed scheduler; the pressure monitor; the first-run link; `gateway.started`; the ordered stop with the 12 s kill and 13.5 s exit |
| `installer`                          | `installer`                    | `--install-missing` or `installMissingModels`, through `install.byId`, with Go's three events                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `connectionLimits`, `savedConnLimit` | `connectionLimits`             | the flag, else the saved setting (a non-negative integer), else the default; the global cap under the open file limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `firstRunLinkAllowed`                | `firstRunLinkAllowed`          | as Go                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `runningOverrides`                   | `runningOverrides`             | `applyEnv` (a failure logs `config.override-failed`), then `--llm-host`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `labStopStuck`                       | `labStopStuck`                 | see below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `newVideoJobs`                       | `src/gatewayrun/video.ts`      | the job manager over the video service, the converter with `LOCALBASE_FFMPEG` or the managed ffmpeg (made absolute, as `filepath.Abs`), `video.unavailable` and `video.job-containment-failed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## Fixed here (the gateway unit's composition differed from Go)

- The LLM manager ran on a config built from `GatewaySettings` (`settingsConfig`: root, host, port, context and the
  llm selections only). Go runs it on the opened configuration with `conf.ApplyEnv` and `--llm-host` applied. So
  `llm.config()` had no `hfToken`, no `allowExperimental`, and no active or selected stt, tts, image or video model,
  which the media services read through `config: () => llm.config()`. It now gets the stored config with the
  environment applied, `--llm-host` over its host, and `--ctx-size` and `--llm-port` (or the port block's) as
  `ctxOverride` and `portOverride`, as Go's `CtxOverride` and `PortOverride`.
- `stored` (the media hosts and ports, reserves, selections, install-missing) now has the environment applied too
  (`LOCALBASE_STT_HOST`, `LOCALBASE_STT_PORT`), as Go's `cfg` has.
- The running overrides put back `settings.llmHost`, which is the saved host when no flag was given, so a published
  configuration could never change the LLM host. They now put back `--llm-host` only, as Go.
- `logOutages` was not given to the gateway (Go's `gw.LogOutages = sink.Outages`); it is now the event log sink's.
- A stop during startup interrupted the startup half way: the reporter never heard `started` or `stopped`. Now the
  layer is built uninterruptibly, so a stop waits for startup and then stops in order (Go's buffered signal).
- A stop that went as asked exited 130 (Effect's code for an interrupted main fiber). `main.ts` now exits 0 then,
  as Go's `serve` does when `Run` returns nil; `test/gateway.test.ts` checks it.
- A `DocumentError` from the configuration (a `LOCALBASE_*` value or a flag out of range) is `BadInput` (exit 2),
  as Go answers `conf.ApplyEnv`'s `DocumentError`.

### Fixed after review

- `auth.registration-ignored` was never logged: each `github-oauth` registration in `ui-access.json` now logs Go's
  warning, "GitHub sign-in (<id>) is not supported by this version and is ignored.".
- A second SIGINT/SIGTERM during the stop did nothing (the runtime's listener only interrupted the closing fiber
  again). Once the stop on a signal begins, the run's own listener now removes the signal's listeners, the
  runtime's included, and raises the signal again, so its default action ends the process at once (Go's
  `signal.Stop`). A second signal during startup still waits, as Go's buffered channel drops it.
- A listener that failed after it started serving was not watched (and an `error` node emitted then had no
  listener). `listen` now gives `failed`, which settles on a listener error other than the accept errors Go's
  `Serve` retries (`temporaryAcceptError`: EMFILE, ENFILE, ECONNRESET, ECONNABORTED, EINTR, EAGAIN, ETIMEDOUT;
  node keeps accepting after those). The run then logs `Listener failed.` (`gateway.error`), stops in order
  without `gateway.stopping` or `Reporter.stopped`, and fails with `ListenerFailed`, "listener failed: …" (exit 1).
- The kill and give-up timers were cleared before `LocalBase stopped.`, so the usage recorder's last flush ran with
  no deadline. They are now cleared by a finalizer added before the recorder starts, so it runs after that flush, as
  Go's deferred `giveUp.Stop`/`killBackends.Stop` run after its deferred `stopUsage`. (It also covers the update
  check's and the listener's own finalizers, which have nothing left to do by then.)
- `config.save-failed`, `auth.magic-links-clear-failed`, `usage.start-failed` and `config.acknowledge-failed`
  wrote `String(err)` ("SqlError: …"); they now write the error's message, as Go's `err.Error()`.
- `run` was `Effect<void, unknown>`; it is now `Effect<void, RunError>`, the union of what the layer fails with,
  `BadInput` and `ListenerFailed`. `main.ts`'s `failed` takes `RunError` and tells bad input by its tag.
- A catalog that would not load (`loadRoot`) or a lab host file that would not read (`makeHostProvider`) was a
  defect (`Effect.orDie`), which skipped `main.ts`'s error answer (no JSON error line under `--json`). They are
  typed failures now (`CatalogLoadError`, `LabHostError`), answered as Go answers the opener's error (exit 1).

## Deliberate differences

- **Lab mode.** Go's `labStopStuck` exists only in a `localbase_lab` build. Bun has no build tags, so the Effect build
  honours `LOCALBASE_LAB_STOP_STUCK` in a development build (`!releaseBuild()`), as it already honours
  `LOCALBASE_LAB_HOST_FILE`; a release build ignores it.
- **Signals.** Go reads SIGINT/SIGTERM from `signal.Notify`; here `BunRuntime.runMain` interrupts the main fiber, and
  a listener put ahead of its own records which signal it was, for `Shutting down on interrupt.`/`terminated.`.
  Once the stop on a signal has begun, that listener ends the process on the next signal (see above), as Go's
  `signal.Stop` does; a stop that began otherwise (a failed listener, an interruption in a test) keeps ignoring
  signals, as Go's `errc` branch does.
- **Logger.** Go hands its `slog.Logger` to the store, LLM, services and gateway (`st.Log`, `Log:`); in Effect the
  event log is the run's logger (`Telemetry.layer`), which every effect logs through, so there is no field to set.
- **Deps/Opener.** Go's `Run` takes an `Opener`; the Effect run opens the root through `GatewayConfig.layer` (the
  store, migrated and writable, with the config row checked as `openEnv` checks it).

## Go tests ported

`test/gatewayrun/run.test.ts` and `test/gatewayrun/serve.test.ts`:

- `run_test.go`: `TestRunRefusesRootBeforeOpeningIt` (nothing reported, the root untouched),
  `TestRunAsRootWhenAskedTo` (root allowed and an ordinary user both get as far as a held port, `EADDRINUSE`, not
  bad input, the lock let go), `TestASignalDuringStartupStopsInOrder` (an interruption from `afterSignals`:
  streaming, started, stopped; the lock let go; `gateway.stopped` in the event log).
- `connlimits_test.go` (`TestSavedConnLimit`), `loginlink_test.go`, `running_overrides_test.go` (plus an environment
  that changed since start).
- `browser_stylesheet_test.go`, `serve_fields_test.go` (both tests) and `reach_test.go` read `run.go`'s syntax tree
  or import graph; here they read `run.ts`: the statement after `new Browser(` sets the style sheet and nothing
  else does; the keys of the `Server.make` literal are the expected list (Go's minus `Log`, which is the Effect
  logger); `server.close()` comes after `stopRuns` and `stopManagement`; `run.ts`'s relative imports, followed
  through, never reach `src/backup/` (and do reach the gateway, store and runtime).
- A lab-stop test: nothing happens without the variable; with it, a development build's stop never returns.
- Review follow-ups: a `github-oauth` registration logs `auth.registration-ignored` (a whole run); a second SIGINT
  during a stuck stop ends `main.ts serve` at once with the signal (a subprocess, development builds only); the
  finalizer that clears the stop timers comes before the usage recorder starts (source); `temporaryAcceptError`'s
  codes and `ListenerFailed`'s message.

## Left

- `src/runtime/LlmManager.ts`, `LlmRuntime.ts`, `LlamaServer.ts`, `launch.ts`'s `settingsConfig` and
  `src/gateway/infer/service.ts`'s `Inference.layer` are the earlier slice's wiring; serve no longer uses them. They
  belong to the runtime and infer units to remove.
- `--llm-host` is still forced to loopback by `GatewayConfig.resolveSettings` (conf's code) before it reaches the run;
  Go passes any host on and `runtime.BackendHost` keeps an unauthenticated backend on loopback.
- `--no-auth` on a non-loopback host is refused by `resolveSettings` with its own message ("--no-auth requires a
  loopback --host") before `netguard.noAuthHost` can give Go's; both are bad input.
- Serve's `--stt-path`, `--<media>-model-file` and `--llm`/`--no-llm` flags and the CLI's JSON envelope
  (`Streaming()`) belong to the cmd unit.
- The catalog feed scheduler fetches the remote feed in tests that run a whole serve, as Go's does.
- The listener-failure path is tested by its parts (the accept-error codes, the message); no test makes a bound
  node listener fail, since `listen` keeps its `net.Server` to itself.
