<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: runtime

The model runtimes (`internal/runtime`): planning a launch, admitting it against memory, starting and
supervising the backend processes, and switching between models.

**Status: the package is complete; its gateway wiring is partial.** Everything in `internal/runtime` is ported: the process supervisor, the
full LLM manager (several backends, its wait queue, placement, the install gate, emergency stop, unload and
close), the default-model chooser, the media services (stt, tts, image, video: their adapters, queue, switch with
preflight, settle, rollback and reload, crash recovery, peak sampling, unload), idle recovery and the pressure
monitor. Every Go test of the package is ported or named below with the reason it is not. The gateway serves chat
through the LLM manager, with idle recovery and the pressure monitor running. The manager is not yet given
Go's install (`--install-missing`), library gate, selection key or activation, and the media services are not
built: the Effect gateway has no library gate, no media routes and a `query_only` database (other units).
"What is left" says what that wiring needs.

## Ported

| Go                                                                                                  | Effect                                                                      | Shape                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan.go`                                                                                           | `src/runtime/plan.ts`                                                       | `planLLM` (context from memory: recommended, CPU ceiling, explicit and override; KV-cache sized parallel slots from the GGUF geometry; q8_0 or f16 KV; mmproj; decision and embedding launches; measured demand for reference entries; the context budget and its reasons), `planArgs`, `allocateParallel`, `recommendedContext`, `cpuContextCeiling`, `cpuSlots`, `backendHost`, `applyObserved`, `raiseToObserved`, `mediaShape`, `darwinArm64`, `fmtInt`                                                                       |
| `ports.go`, `backend_ports.go`                                                                      | `src/runtime/ports.ts`                                                      | `MEDIA_DEFAULT_PORTS`, `PORT_ORDER`, `portInBlock`, `backendPorts`, `dials`, `portListening`                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `fit.go`                                                                                            | `src/runtime/fit.ts`                                                        | `Fit`, `fitJson`, `referenceShape`, `fitFor`, `modelFit` (fails with the store's `ReadError` for a failed peak read), `observedFit`                                                                                                                                                                                                                                                                                                                                                                                               |
| `target.go`                                                                                         | `src/runtime/target.ts`                                                     | `Target`, `Gate`, `taskOf`, `weights`, `projectorFile`, `artifactPath`, `targetTask`, `weightsBytes`, the voice helpers, `runsHere`, `cpuOnlyBackend`, `gpuAccelerator`, `declaredDemand`, `replaceTemplates` (strings.NewReplacer)                                                                                                                                                                                                                                                                                               |
| `capabilities.go`                                                                                   | `src/runtime/capabilities.ts`                                               | `analyzeChatTemplate`, engine, GGUF, whisper, safetensors, checkpoint and diffusers detection with a file cache, `detectCapabilities`, `resolveCapabilities`/`resolveCapabilitiesWith`, `mismatchJson`, `capabilitiesFor`, `probeLlamaServer`                                                                                                                                                                                                                                                                                     |
| `binaries.go`, `runtime_install.go`, `misaki.go`                                                    | `src/runtime/binaries.ts`                                                   | the Go and TS manifests, `release`, `hasPinnedRuntime`, `executable`, `resolveBinary`, `supportPath`, `ensureBinary` (download with the idle timeout, size and sha256 check, receipt, repair, a lock per runtime family that a waiter can leave), `mergeMisaki`                                                                                                                                                                                                                                                                   |
| `runtime_install.go` (archives)                                                                     | `src/runtime/archive.ts`                                                    | a tar (ustar, GNU long names and links, pax) and zip reader: `extractTarGz`, `extractZip`, `safeTarget`; links must stay inside the package, judged from its real path, no write through a link, O_NOFOLLOW                                                                                                                                                                                                                                                                                                                       |
| `survivors.go`, the guard of `process.go`                                                           | `src/runtime/survivors.ts`                                                  | `recordBackend` (`<root>/runtime/backends/<runtime>-<pid>.json` with the root's real path, device and inode, the process's start time and executable; removed when the process is done), `sweepBackends`/`sweepOne` (TERM, 5 s, KILL of the group; a reused pid or a record from another or moved root is left alone), `startGuard`, `identifyRoot`, `processIdentity`, `pidExists`, `groupAlive`, `listenerPIDs`, `lsofPath`                                                                                                     |
| `admission_events.go`, `recovery.go` (settle)                                                       | `src/runtime/events.ts`                                                     | `MODALITY_COMPONENTS`, `logAdmissionRejected` (`runtime.memory-admission-rejected` with the diagnostics and stage context), `logRolledBack` (`model.switch-rolled-back`), `settleAfterStop` (100 ms steps for up to 10 s), `redactOutputURLs`; `admissionApiError` is httpx's AdmissionError case (422 `model_too_large`, 503 `insufficient_memory` with Retry-After 5)                                                                                                                                                           |
| `files.go`                                                                                          | `src/runtime/files.ts`                                                      | `fileExists`, `fileSize`, `atoi`, `byteOrder`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `errors` of `llm.go`, `service.go`                                                                  | `src/runtime/errors.ts`                                                     | the runtime's typed errors with Go's messages (`QueueFullError`, `UnavailableError`, `StartupFailedError`, `NotInstalledError`, `BusyError`, …)                                                                                                                                                                                                                                                                                                                                                                                   |
| `process.go`                                                                                        | `src/runtime/process.ts`                                                    | `Process` (startup capture of 4 MiB with 64 KiB lines, `startupLog`, `exitErr` in Go's text, `stop` with the group grace, `waitHealthy` with Go's messages and the lsof foreign-listener check), `startProcess` (own scope, cleaned env, debug lines only at Debug, the drain limit and cap, `awaitOutput`, `endGroup` logging `runtime.group-survived`), `portBusy`, `checkPortFree` (names `another process (pid N)`), `killAllBackends`, `spanned`                                                                             |
| `waitqueue.go`                                                                                      | `src/runtime/waitqueue.ts`                                                  | `Queued`, `newQueued`, `removeQueued`, `answer`, `waitQueued` (deadline; an interrupted waiter gives back a lease it was granted)                                                                                                                                                                                                                                                                                                                                                                                                 |
| context cancel-with-cause                                                                           | `src/runtime/life.ts`                                                       | `Life` (`cancel(cause)`, `done`, `bound`, `sleep`, `background`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `llm.go`, `llm_queue.go`, `llm_backend.go`, `unload.go`, `set.go`, `default_llm.go`, `placement.go` | `src/runtime/llm.ts`                                                        | `LLM`: `resolve`, `plan`, `acquire` with the FIFO queue and `Lease`, switch with preflight, settle, rollback and restore, `install` (capability probe) and `ensureInstalled`, `launchCommand` (managed `ensureBinary`), crash watch with peak sampling, `emergencyStop`, `stopLoads`, `close`, `unload`, `snapshot`, the idle peer methods, `place`/`placeWith`, `checkPlacement`, `loadedPlacement`, `previewPlacement`, `nextLoadBytes`, `defaultModel`/`chooseDefault` (dwell, samples, margin), `fitsNow`, `previewAdmission` |
| `placement.go` (`HostPlacement`)                                                                    | `src/runtime/hostPlacement.ts`                                              | `hostPlacement` (stored placement request and device facts) and `hasFlag` (`--help` of the binary, cached)                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `recovery.go`                                                                                       | `src/runtime/recovery.ts`                                                   | `IdleRecovery` (`recover`, `retryAfterRecovery`, `evictIdle`, `evictAll`, the reclaim grace), `recoverable`                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `pressure.go`                                                                                       | `src/runtime/pressure.ts`                                                   | `PressureMonitor` (`poll` serialized, `run`, `runtime.memory-pressure-changed`, failing video on critical)                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `httpx` RuntimeError case                                                                           | `src/runtime/events.ts`                                                     | `runtimeApiError` (queue full and timeout 429, not found 404, emergency 503, unloading 503 with Retry-After 2, install consent 409, launch 409, `backend_startup_failed` 503, placement 422/503/409, admission), `logStartFailed`, `logStopped`                                                                                                                                                                                                                                                                                   |
| (gateway wiring)                                                                                    | `src/runtime/launch.ts`, `LlmManager.ts`, `LlamaServer.ts`, `LlmRuntime.ts` | `settingsConfig`/`launchPlan`; `LlmManager` builds the controller, the host placement and the `LLM` and stops it on shutdown; `LlamaServer` and `LlmRuntime` keep the slice's interfaces over it. The slice's `Admission.ts` is gone                                                                                                                                                                                                                                                                                              |

The media services:

| Go                                                           | Effect                   | Shape                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------ | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `service.go`, the Service half of `unload.go`, `recovery.go` | `src/runtime/service.ts` | `Service` (`resolve`, `acquire` with the FIFO queue and `ServiceLease` (`release`, `interrupted`, `kill`), switch with preflight (switch-preflight and video start-preflight events), activation, the install check, settle, `rollBack` and `reloadRestored`, `start` (port check, reserve, record, health with the adapter's budget), crash watch with peak sampling by backend, `previewAdmission`, `installConsent`, `activity`, `snapshot`, `emergencyStop`, `stopLoads`, `close`, `unload`, the idle peer methods), `demand` (observed peaks raise the estimate), `estimatedDemand`, `catalogServiceDemand`, `preflightsFromCatalog`, `binary`, `command` (whisper-server, crispasr, tts-server, sd-server image and video, process-openai) |
| `image.go`                                                   | `src/runtime/image.ts`   | `imageModelArgs` (checkpoint, diffusion-qwen3, diffusion-flux1, generation arguments), `imageLoraPath`, `sdServerCommand` (artifact check, launch options, Linux `LD_LIBRARY_PATH`, 30 s / 180 s budget), `requireSdGPUContract` (asked with the gateway's credentials withheld)                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `speech.go`                                                  | `src/runtime/speech.ts`  | `speakerFiles` (catalog reference clips and stored custom voices), `ttsServerCommand`, `crispasrCommand` (Kokoro only, Misaki dictionary, blocked proxies, cache, GPU or `--no-gpu`, marking opt-out), `speechMarking`, the speech constants                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `video.go`                                                   | `src/runtime/video.ts`   | `videoTarget`, `videoEligible` (experimental opt-in, `model_hardware_ineligible` with the catalog's refusal), `sdVideoArgs`, `sdVideoCommand` (artifact presence, size and sha256 through `install.verify`, `--max-vram` on a discrete GPU, 180 s budget)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

`LlmManager` first holds the root's gateway lock (`runtime/gateway.lock`, the one Go's `r.LockAs` takes, with
the gateway's host, port and `LOCALBASE_SERVICE_ID`/`_TOKEN`): it keeps the lock when this process already owns
it, else takes it for the layer's life. Only then does it sweep `runtime/backends`, as Go sweeps only after
`LockAs` succeeds: a root another live gateway (Go or Effect) serves fails the start with Go's message
(`another LocalBase gateway (pid N) is serving <root>`) before the sweep could signal that gateway's backends.
The `serve-initialize` operation lease Go holds around `LockAs` lives outside the root and belongs to the
gateway unit, which will also own the lock; until then the manager's own lock is what guards the sweep.

The manager gets Go's `Placement` (`hostPlacement` with the stored per-device choice, the device id from
`backends.deviceId` and the controller), `GPUPool` (`RESERVE_BYTES`, sampling nvidia-smi) and `BeforeSwitch`
(the Metal GPU limit read through `probeGpuWorkingSet` from the managed llama-server, 5 s, logged once as
`memory.gpu-limit`; also started once in the background, as Go does). The database is `query_only`, so it gets
the store's reads (`reads`: `observedPeaks`, `placement` over the gateway's SQL client) rather than the store:
admission uses the observed peaks Go recorded under the root, and a stored placement choice applies.

The gateway builds the memory controller from the stored `memory.systemReserve` (15 % / 8 GiB when the config
cannot be read) and a host provider. A development build honours `LOCALBASE_LAB_HOST_FILE`, as the Go lab wiring
does; a release build never reads it. `LlmManager` also builds the `IdleRecovery` (the LLM is its peer, and it is
the LLM's `recovery`) and runs the `PressureMonitor` over it in the layer's scope, every 2 s, as
`gatewayrun` does.

## Go tests ported

- `test/runtime/plan.test.ts`: `plan_test.go` (the `llm-plans.json` golden against TypeScript;
  `TestGeometryMatchesTypeScript` runs only with `LOCALBASE_TEST_MODELS_DIR`, as in Go),
  `plan_args_test.go`, `ports_test.go`, `backendHost`.
- `test/runtime/fit.test.ts`: `fit_test.go` (the `catalog-memory.json` golden), `fit_read_test.go`,
  `observed_fit_test.go`, `capabilities_test.go` (the resolution golden, `analyzeChatTemplate`, and
  `TestDetectCapabilitiesMatchesTypeScript`, which runs only with `LOCALBASE_TEST_MODELS_ROOT`, as in Go).
- `test/runtime/install.test.ts`: `runtime_install_test.go`, `install_lock_test.go`, `misaki_test.go`,
  `ffmpeg_test.go`, `tar_links_test.go` (all six), `stall_test.go` (`TestRuntimeDownloadStallEnds`, through
  `ensureBinary` with the idle timeout given by a `ConfigProvider`).
- `test/runtime/survivors.test.ts`: `survivors_test.go` except the cases that need the Go `Process` and the
  media service (below); the gateway-death case runs a stand-in gateway (`guardHelper.ts`) and kills it.
- `test/runtime/events.test.ts`: `output_redact_test.go`, and the settle of `recovery.go`.
- `test/gateway.test.ts` (end to end with the Go fake backend): memory refusal (503 `insufficient_memory`,
  logged), a model that can never fit (422), the backend record following the process, the switch preflight
  keeping the current model, restore after a failed switch (`FAKE_FAIL_MODEL`), and a second gateway on the
  same root refused with the first one's backend left running and its lock removed on stop.

- `test/runtime/process.test.ts`: `group_test.go`, `output_loss_test.go`, the LLM-free cases of `port_ownership_test.go`
  (exited child, port release, wildcard listener), `TestOutputWithDebugOffAllocatesNothingPerLine`,
  `TestABackendDoesNotGetTheGatewaysCredentials`, `TestWaitHealthyRejectsForeignListener`, killAll (17 cases).
- `test/runtime/llm.test.ts`: `llm_test.go`, the LLM cases of `close_cancels_test.go`, `startup_accounting_test.go`,
  `stop_once_test.go`, `TestLLMRefusesOccupiedPort`, plus unload and `Life` (16 cases).
- `test/runtime/llm_events.test.ts`: `TestLLMSwitchRejectedEvents`, `stop_events_test.go` and the LLM half of
  `gate_install_test.go` (4 cases).
- `test/runtime/default_llm.test.ts`: all of `default_llm_test.go` (8 cases).
- `test/runtime/placement.test.ts`: `placement_test.go`, `one_figure_test.go`, `TestCPUOnlyScalingReachesThePlan`
  (11 cases).
- `test/runtime/admission_order.test.ts`: `admission_order_test.go`, `host_scaled_test.go`,
  `preview_missing_test.go` and the feed cases (19 cases).
- `test/runtime/pressure.test.ts`: all of `pressure_test.go`: the `memory-pressure.json` golden (6 cases) and
  `TestPressureStopsRuntimes` (a real LLM and STT under the monitor: idle STT stopped on constrained, the active
  LLM kept and answering, a queued request rejected with the memory emergency on critical, admission refused
  through two normal samples, and the WARN/ERROR/INFO transitions).
- `test/runtime/service.test.ts`: `service_test.go`, `service_queue_test.go`, `TestServiceClaimHoldsRequests`,
  `TestServiceRefusesOccupiedPort`, `TestEmergencyStopEndsAStartingService`, `TestAStoppedServiceLaunchEndsTheGatesWork`,
  the media half of `gate_install_test.go`, `TestServiceBinaryDownloadHonorsTheSwitch`,
  `TestServiceAndLLMRecordTheirBackends` (stt; the LLM half is in `survivors.test.ts`), the service half of
  `close_waits_test.go` (`TestServiceCloseWaitsForMemorySample`, `TestServiceClosePromptDuringMemorySample`,
  `TestAPeakThatCannotBeWrittenComesRoundAgain`), `TestAMediaPeakIsRecordedForItsBackend` (from
  `media_observed_test.go`) and a service unload (19 cases; the sampling cases run on macOS, as in Go).
- `test/runtime/media_admission.test.ts`: `media_admission_test.go` (the `media-admission.json` golden, fit before
  install, idle recovery), the rest of `media_observed_test.go`,
  the service cases of `admission_events_test.go` (`TestSwitchPreflightRejectedEvent`, `TestPostStopRollback`,
  `TestStartRejectedEvent`) and `TestCloseEndsARestoredModelsReload` (18 cases).
- `test/runtime/video.test.ts`: `video_args_test.go`, `video_refusal_test.go`, `adapters_test.go` (against
  `service.ts` and `llm.ts`), `TestAskingABackendsProgramKeepsCredentialsBack` (6 cases; `TestSDServerAcceptsVideoArgs`
  runs only with `LOCALBASE_SD_SERVER_BINARY`, as in Go).
- `test/runtime/llm_lifecycle.test.ts`: `test_hooks_test.go` (the hooks), `TestPortDuringSetConfig`,
  `TestLLMClaimHoldsRequests`, `TestAStoppedLLMLaunchEndsTheGatesWork`, `TestInstallRefusesAnEndedSwitch`,
  `TestCloseDoesNotWaitOutAnLLMSettle`, `TestLLMCloseWaitsForMemorySample`, `TestLLMClosePromptDuringMemorySample`,
  `TestFootprintHonorsCancel`, `TestCapabilitiesThatCannotBeStoredAreNotSilent` (10 cases).
- `test/runtime/waitqueue.test.ts`: all of `waitqueue_test.go` (5 cases).
- `starting_evict_test.go`'s LLM cases are in `llm.test.ts`; `TestLLMSwitchRejectedEvents` (from
  `admission_events_test.go`) in `llm_events.test.ts`; `backend_env_test.go`'s first case and
  `output_cost_test.go` in `process.test.ts`.

## Go tests not ported

- `test_hooks_test.go`'s `processOptions` and `installOptions` halves: in the port those defaults are inline
  (`options.drainLimitMs ?? OUTPUT_DRAIN_LIMIT_MS`, `o.manifest === undefined`), with nothing separate to test.
- `TestPortDuringSetConfig` tests a data race Go can have and a JS thread cannot; the port checks only that the
  port follows the configuration.

## Deliberate differences

- The guard. Go starts `/bin/sh` inside the backend's process group and signals group 0. A Bun child cannot be
  put into another process's group, so the guard leads its own group and signals `-pid` of the backend. It still
  waits on a pipe only the gateway holds, so it acts however the gateway dies, and it never touches another group.
  It is started with `node:child_process` (detached, unreferenced) rather than the Effect spawner, because the
  spawner's handle is scoped and the guard must outlive the scope of a crashed gateway.
- The sweep is an Effect that sleeps between its probes instead of blocking, so a backend that is this process's
  own child is reaped while the sweep waits.
- The gateway opens the database `query_only`, so the gateway's LLM manager has the store's reads but no store:
  observed peaks and the placement choice are read, but it does not sample peaks into the store or record probed
  capabilities there. The manager does both when given a store (the tests).
- The manager's fibers log in the context captured when it is made (`LLM.make`); `defaultModel` logs in the
  caller's.
- `waitHealthy` probes with `node:http`, not `fetch`, so a test that replaces the global `fetch` cannot change it.
- Correction to an earlier note: Go answers 503 `backend_startup_failed` only for a `BackendStartError` (a manual
  or imported backend). A library model that fails to start answers 503 `service_unavailable`, which is what the
  port does.
- The shared `test/fixture.ts` now writes the model files sparse at their catalog sizes, because the install
  check (`installation`) compares sizes and the old 4 KiB placeholders answered 409.
- `GateAnswer.target` may be `undefined`, Go's nil target (the managed llama-server runs the model). A Service
  needs a target: an undefined one, or no gate, fails the start with `runtime failed to start: no backend
selection`, Go's message for a missing gate (Go would dereference the nil target).
- A Service's `extraKey` is an Effect (the TS voice stamp reads the store); Go's is a plain function.
- `Service.previewAdmission` returns the install a request would still need as `missing` beside the preview,
  where Go returns the preview together with a `NotInstalledError`.
- A video job's `ServiceLease.kill` uses the same once-only stop as every other stop, so a kill racing a crash or
  an emergency stop logs and frees the memory once.
- Bun keeps using an `HTTP_PROXY` a test set even after the test removes it, so a later test that reaches a
  loopback server with `fetch` (the capability probe) sets `NO_PROXY` for loopback.

## What is left

These are outside `internal/runtime`; they belong to the units that port the gateway's library and media routes.

- Building the media services in the gateway (Go `gatewayrun`: one `Service` per modality with the library's
  `GateFor(task)`, its selection key, the `LOCALBASE_*` binary overrides, the media ports, and for tts the voice
  stamp and marking as `extraKey`), and registering each with the `IdleRecovery` the LLM manager builds
  (`m.d.recovery.add(service)`). The Effect gateway has no library gate or media routes yet, so a service built
  now could start nothing. The pressure monitor's `failVideo` waits for the video jobs.
- A gateway store for peak sampling and capability recording, once the database is not `query_only`.
- The rest of Go's `NewLLM` wiring in `gatewayrun`: `Install` (`--install-missing` or
  `installMissingModels`, through `install.ByID`, which records the install in the store and so needs a writable
  database; the Effect `serve` has no such flag yet), and `Gate`, `SelectionKey` and `Activate` (the library's
  backend selection and `conf.RecordActive`, a store write). Without them every model runs on the managed
  llama-server, a missing model answers 409 with the install hint, and a switch does not record the active model.
- The gateway unit takes over the root lock (and the `serve-initialize` lease around it) from `LlmManager`,
  which keeps a lock this process already holds.
