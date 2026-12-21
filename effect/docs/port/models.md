<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: models

Logical model records and file inspection (`internal/models`), and memory estimates, host memory and admission
(`internal/memory`, with `internal/memory/memorytest`).

## Ported

| Go                                         | Effect                                         | Shape                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------ | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `models/model.go`, `importtask.go`         | `src/models/model.ts`                          | `Fact` (`of`, `known`, `merge`, `unknownString`/`unknownInt`), `Source`/`Artifact`/`Variant`/`Model` with Go's zero values (`source`, `artifact`, `variant`, `model` fill them), the `SOURCE_*`, `ROLE_*`, `HASH_*` constants, `TASKS`, `validId`, `validate` (Go's error text or undefined), `variantById`, `hasTask`, `required`, `totalBytes`, `custom`, `importTask`, `marshalModel` (json.Marshal), `exportModel` (Export), `decodeModel` (json.Unmarshal), `parseDefinition`, the codecs |
| (encoding/json)                            | `src/models/gojson.ts`                         | Go's JSON for these records: a parser with Go's syntax errors word for word (`parse`), typed codecs (`string`, `bool`, `int`, `bigint64`, `slice`, `stringMap`, `ptr`, `struct`, `anyValue`) that decode as Unmarshal does (case-insensitive keys, unknown keys ignored, the first type error with Go's `Struct.field.path` context, decoding into existing values) and encode as Marshal/MarshalIndent (field order, omitempty, Go's escaping, nil slices as `null` via `NIL`)                |
| `models/legacy.go`                         | `src/models/legacy.ts`                         | `fromSpec` (with the `catalog-variants.json` overlay, decoded as Go decodes it)                                                                                                                                                                                                                                                                                                                                                                                                                |
| `models/inspect.go`                        | `src/models/inspect.ts`                        | `inspectFileSync`/`inspectFile`, `inspectVariantSync`/`inspectVariant`, `complete`, `sidecarArchitecture`, `FileFacts`, `Inspection`, `MAX_SPLIT_COUNT`, `MAX_VARIANT_ARTIFACTS`; the pickle check reads a ZIP's central directory as `archive/zip` does                                                                                                                                                                                                                                       |
| `memory/estimate.go`                       | `src/memory/estimate.ts`                       | `Demand`, `MIB`/`GIB` and the overhead constants, `minimumMemoryGB`, `observedMargin`, `LLMShape`, `fallbackShape`, `resolveShape`, `LLMLaunch` (`llmLaunch`), `contextPerSequence`, `llmTerms`, `estimateLLM`, `hostExtraBytes`, `measuredDemand`, `measuredDemandWith`, `launchShape` (Go's `LLMLaunch.LaunchShape`), `measuredLLMDemand`                                                                                                                                                    |
| `memory/catalog_estimate.go` (records)     | `src/memory/measurements.ts`                   | `Measurement`, `MEASUREMENTS`, `measurementsJson` (Go's `MeasurementsJSON`), `byModel`                                                                                                                                                                                                                                                                                                                                                                                                         |
| `memory/catalog_estimate.go`               | `src/memory/catalogEstimate.ts`                | `estimateSTT`, `estimateTTS`, `estimateImage`, `estimateVideo`, `llmReference`, `estimateCatalog`, `measuredCatalog`, `feedPeakMatchesLaunch`, `selectFeedPeak`, `feedDemand`                                                                                                                                                                                                                                                                                                                  |
| `memory/controller.go` (errors)            | `src/memory/admission.ts`                      | `AdmissionError` (Go's `Error()` as `message`, `toJSON` without the NVIDIA field), `admissionError`, `AdmissionDiagnostics`, `admissionAttributes` (Go's `Attributes()`, as pairs)                                                                                                                                                                                                                                                                                                             |
| `memory/controller.go`                     | `src/memory/controller.ts`                     | `Controller` (`make`, `reserve`, `checkAdmission`, `poll`, `snapshot`, `runtimes`, `preview`, `headroom`, `reserved`, `pressureState`, `settling`, `projected`, `reserveBytes`, `topology`), `Reservation` (`materialize`, `bytes`, `release`), `Reserve`, `reserveBytes`, `ReservationExistsError`, `Transition`, `RuntimeMemory`, `AdmissionPreview`                                                                                                                                         |
| `memory/host.go`, `host_lab.go`            | `src/memory/host.ts`                           | `Topology`, `Snapshot`, `HostProvider` (its optional `footprint` and `nvidiaPresent` are Go's `FootprintSampler` and `NVIDIAReporter`), `makeHostProvider`, `DarwinHost`/`darwinHost`, `linuxHost`, `meminfo`, `labHost`, `probeGpuWorkingSet`, `footprint`/`footprintWith`, `appleWorkingSetHeuristic`, `parseVMStat`, `parseListDevices`, `parseFootprint`                                                                                                                                   |
| `memory/specs.go`                          | `src/memory/specs.ts`                          | `Specs` (`specs`, `specsJson`), `NvidiaGPU`, `GPUMemory`, `detectSpecs`, `detectNvidia`, `nvidiaPresent` (once per process), `gpuMemoryNow`, `parseNvidiaSMI`, `parseGPUMemory`, `sysctlString`/`sysctlInt`                                                                                                                                                                                                                                                                                    |
| `memory/gpupool.go`                        | `src/memory/gpupool.ts`                        | `GPUPool` (`make`, `admit`), `GPUReservation` (`resident`, `release`)                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `memory/gib.go`, `status.go`, `refusal.go` | `src/memory/gib.ts`, `status.ts`, `refusal.ts` | `gibText`, `bytesText`, `sizeText`, `hardwareStatus`, `refusalText`                                                                                                                                                                                                                                                                                                                                                                                                                            |
| (processes)                                | `src/memory/process.ts`                        | `output`: a program's stdout (or combined output) when it exits 0, through `ChildProcessSpawner`                                                                                                                                                                                                                                                                                                                                                                                               |
| `memory/memorytest`                        | `test/memory/memorytest.ts`                    | `unsampled`, plus the package's own test hosts (`FakeHost`, `measured`, `controllerOf`)                                                                                                                                                                                                                                                                                                                                                                                                        |

## Go tests ported

All of them.

- `test/models/models.test.ts`: `models_test.go` (whole catalog, Merge, formats), `definition_test.go`. Plus
  `definitions.golden.json` (43 inputs: Go's syntax and type error texts, Export and Marshal bytes, Validate text) and
  `fromspec.golden.json` (json.Marshal of FromSpec for all 78 built-in and former entries), both written by the Go
  build; regenerate them with Go when the catalog changes.
- `test/models/inspect.test.ts`: `inspect_limits_test.go` (10 implausible splits, real splits, the largest split,
  sidecar limit, nested header), `inspect_pickle_test.go` (all cases, plus a ZIP whose count lies), the seeds of
  `inspect_fuzz_test.go` plus 200 random inputs. The heap watchdog is not ported; the sidecar test checks RSS growth.
- `test/memory/controller.test.ts`: `controller_test.go`, `admission_boundary_test.go`, `admission_sweep_test.go`,
  `sampler_race_test.go` (as concurrent fibers; the "plain host uses Footprint" half checks a real footprint of this
  process on macOS), `nvidia_stamp_test.go`, `unsampled_test.go`; plus bypass, the ledger (headroom, reserved,
  runtimes, preview) and the shared display reading.
- `test/memory/diagnostics.test.ts`: `diagnostics_test.go` against `testdata/admission-diagnostics.json`.
- `test/memory/host.test.ts`: `gpulimit_test.go` (probe, fallbacks, hung binary, credentials kept back),
  `gpupool_test.go`, `nvidia_test.go`, the parsers of `controller_test.go`; plus the lab host and this machine.
- `test/memory/text.test.ts`: `bytes_text_test.go`, `status_test.go`, `reserve_table_test.go` (against
  `docs/internals/memory-reserve.md`); plus every `refusalText` branch.
- `test/memory/estimate.test.ts`: the estimate and measured half of `internal/runtime`'s
  `TestCatalogMemoryMatchesTypeScript` (`testdata/catalog-memory.json`); the fit half is runtime's. Plus the
  measurements file, margins, shapes and feed peaks.

## Deliberate differences

- **Effects**: everything that runs a program (vm_stat, sysctl, footprint, nvidia-smi, llama-server) is an Effect
  needing `ChildProcessSpawner`; `makeHostProvider`, `Controller.make` and `GPUPool.make` take it from context once and
  the provider, controller and pool need nothing after that. Go's `context` deadlines are interruption: interrupting
  a probe stops the program (the 3 s nvidia-smi limit is a timeout). Controller methods that sample are Effects;
  bookkeeping (`materialize`, `release`, `reserved`, `pressureState`, `settling`) is synchronous. Go's mutexes become
  synchronous steps between samples; display readings are serialized with a semaphore as Go's `viewMu` does.
  File inspection is synchronous (`*Sync`) with Effect wrappers, as `gguf` does.
- **Interfaces**: Go's `FootprintSampler`/`NVIDIAReporter` are optional fields of `HostProvider`. `NVIDIAPresent` is
  resolved when a controller or pool is made (it is asked once per process in Go too). `ProbeGPUWorkingSet` returns
  the limit or undefined instead of `(int64, bool)`.
- **The lab host**: Go compiles it into `localbase_lab` builds only. Here `labHost(path)` exists in every build but is
  used only when the caller passes the file to `makeHostProvider(labHostFile)`; the lab wiring (gatewayrun) owns
  reading `LOCALBASE_LAB_HOST_FILE`. An unreadable file at start fails with `LabHostError` where Go panics.
- **Nil and empty**: records keep Go's zero values. A nil slice is the shared `NIL` array, so it marshals as `null`
  and `[]` stays `[]`; a nil map is `NIL_MAP`. Code that builds an empty array where Go would have appended to a nil
  slice marshals `[]` where Go writes `null`.
- **JSON details**: invalid UTF-8 in a string becomes U+FFFD per WHATWG's maximal subpart (Go: per byte); keys fold
  with `toLowerCase` (Go: Unicode simple folding, e.g. the Kelvin sign); int64 values past 2^53 lose precision except
  in safetensors shapes, which use bigint and wrap as Go's int64 does.
- **GGUF numbers past 2^53**: the shared GGUF reader keeps them as NaN, so a refused `split.count` of 2^62 says
  `(NaN)` where Go says `(4.611686018427388e+18)`; other values print as Go's `%v` does (`1e+12`).
- **Errors**: `AdmissionError.message` is Go's `Error()`. A second reservation is `ReservationExistsError` with Go's
  text. `os.Open` failures in inspection use Go's reason for the common errnos.
- **ZIP**: none. The pickle check lists raw names from the central directory as `archive/zip` does: end record
  search, zip64 locator, `readDirectoryHeader`'s rules (a compressed size or header offset of 0xFFFFFFFF needs a zip64
  extra field), the base offset correction only when such a header reads, io.EOF versus ErrUnexpectedEOF, and the
  count modulo 65536. Names are compared as `strings.EqualFold(filepath.Ext(name), ".pkl")` on their bytes, so the
  Kelvin sign counts as k.
- **LOCALBASE_GPU_WORKING_SET_GB**: read with a port of `strconv.ParseFloat` (hex floats, underscores, Inf/Infinity,
  ErrRange past float64) after `strings.TrimSpace`. A value past int64 converts as Go's `int64(f)` does on the running
  architecture: MaxInt64 on arm64, MinInt64 on amd64.
- **Lab host file**: decoded with `gojson` into Go's `labHostFile`, so wrongly typed values and case-insensitive keys
  behave as `json.Unmarshal` does. The error text of an unreadable file is Node's, not Go's `os.ReadFile` text.
- **AdmissionError JSON**: only Go's test marshals it; `toJSON` gives Go's exported field names without
  `NVIDIAPresent`, with `CapturedAt` as an ISO string.

## Left undone

- Nothing in the unit's Go code. Callers (runtime, library, gateway admin, CLI doctor/models/placement) are other
  units; `internal/runtime`'s fit test half (`FitFor`) belongs to runtime.
