<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: admin-models

`internal/gateway/admin/models`: model management (install, uninstall, enable, disable, activate, cancel),
the default chat model list, Hugging Face discovery, imports and backend selection, auth profiles, model
metadata, placement and unload.

## Ported

| Go                  | Effect                                      | Shape                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `management.go`     | `src/gateway/admin/models/handler.ts`       | `Handler` (`make` reads `runtime/model-operations.json`, a running install recorded as interrupted, an old failure given reason `unknown`), `Options`, `Runtimes`, `Placement`/`storedPlacement`, `reportReads` (the gateway's `reportReads`), `inspectModel`, `installConflict`, `heldModels`, `referencedModels`, `disableDefaultMessage`, `failedInstallDetail`, `updateConfig`, `activateFirstInstall`, `readManagement`, `runManagement`, `startInstall`, `stopInstall`, `waitManagementIdle`, `stopManagement`, the detail texts |
| `management.go`     | `src/gateway/admin/models/files.ts`         | `MgmtError` (Go's `mgmtError`), `ManagementFailure` (any other failure), `safeFile`, `storageAt` (`fs.statfsSync`)                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `management.go`     | `src/gateway/admin/models/management.ts`    | `modelManagementAPI`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `default_models.go` | `src/gateway/admin/models/defaultModels.ts` | `defaultChatModelsAPI`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `discovery.go`      | `src/gateway/admin/models/discovery.ts`     | `parseDiscovery`, `modelDiscoveryAPI`, `discoveryInstall`, `hubTokenOr`                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `imports.go`        | `src/gateway/admin/models/imports.ts`       | `backendsAPI`, `modelBackendAPI`, `modelImportsAPI`, `authProfilesAPI`                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `metadata.go`       | `src/gateway/admin/models/metadata.ts`      | `modelMetadata` (dispatching `/placement`, `/admission`, `/unload` below a model, as Go does), `pathUnescape` (`url.PathUnescape`)                                                                                                                                                                                                                                                                                                                                                                                                     |
| `placement.go`      | `src/gateway/admin/models/placement.ts`     | `placementAPI`, `placementRuntimeState`, `placementJSON`, `pendingNextLoad`, `rfc3339`                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `unload.go`         | `src/gateway/admin/models/unload.ts`        | `unloadAPI`, `loadedRuntime`, `UNLOAD_WAIT_MS`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| (encoding/json)     | `src/gateway/admin/models/json.ts`          | `encode` (structs in field order, `Raw` text from other packages' codecs passed through), `sorted`/`sortedDeep` (Go maps), `Reply` (the headers Go sets on the writer before deciding, kept on error answers too)                                                                                                                                                                                                                                                                                                                      |
| (json.Unmarshal)    | `src/gateway/admin/models/decode.ts`        | `unmarshalFields`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

`models.ts` re-exports the unit. Every route is an `Effect` answering an `HttpServerResponse` with the
`HttpServerRequest` in context (the placement and metadata routes also need the `ChildProcessSpawner`, for
`LLM.resolve`). Errors are answered, never failed: the effects have `never` as their error.

Answers are written as Go writes them: a `map[string]any` with sorted keys, a struct in field order, and a
value Go round-trips through a map (the model metadata with a placement, `placementJSON`) sorted all the way
down. Backend definitions, hosts, selections, recommendations, import plans and jobs use the codecs the
backends, acquire and library units already have (`J.marshal`, `marshalPlan`, `marshalJob`). A job read with
GET is written without a trailing newline, as Go's `w.Write(json.Marshal(job))`.

The install runs in a fiber forked in the handler's context (the context `Handler.make` ran in). Its lease
work is a child fiber; a cancel interrupts it. Go's lease wait and checks do not read the install's context, so
the child starts uninterruptible (a cancel before it runs, while it waits for the lease, or during the checks
is held back) and only the download is interruptible: the install is accepted with 202, the cancel ends the
download as soon as it starts, and the install reads `cancelled`. `stopManagement(grace)` waits for the install, then marks the handler stopping and
interrupts it: the operation reads `failed` with `INTERRUPTED_DETAIL` and reason `interrupted`. A failure's
reason is `install.reasonOfCause` of the fiber's cause.

## Go tests ported

- `steps_test.go` (all 4) → `test/gateway/admin/models/steps.test.ts`, on `harness.ts` (`harness_test.go`:
  a scratch root, the built-in catalog with former entries, a configured store and an LLM manager that is
  never started).
- From `internal/gateway`, at the handler: `default_models_test.go`'s `TestDefaultChatModelsAPI`, the rule
  of `pending_next_load_test.go` (`pendingNextLoad` directly), `unload_test.go`'s refusals for a model that
  isn't loaded, and `placement-state` without the token → `routes.test.ts`.

Added: management GET (field order, install state, conflicts, `canManage`), the POST refusals (payload,
413 with `Connection: close`, unknown model, not installed, cancel with nothing running, the local CLI's
cancel only), enable/activate/disable with the saved operations file, the disable refusals, uninstall,
an install refused by its checks, the operations a stopped gateway left, `safeFile`; discovery parsing (14
cases) and refusals; placement (route disabled, the stored choice, custom layers, the context size saved as
explicit, reset, 405, and the layer and context fields read as Go reads an `int`); metadata list and detail; imports without a library; auth profiles; the encoder.
`install.test.ts` runs installs through a stand-in download (`Options.installModel`): accepted with 202,
progress, completion making the first chat model the default, cancel, a cancel while the install waits for
the operation lease, failure with its reason, shutdown.

Not ported: the gateway-level tests that need the whole server (route matrix, OpenAPI, audit lines,
`install_cancel_token_test.go`, `imports_guard_test.go`, `placement_test.go` with a fake MoE GGUF and a
loaded model, the loaded-model unload cases) belong to the gateway unit, which wires these routes.

## Deliberate differences

- **`Options`**: Go's `Caller`, `LocalCLI` and `AuditActor` funcs are Effects over the request (the caller
  defaults to httpx's `principalFrom`); `ReportReads` returns the headers to set; `AdmissionAPI` is an Effect
  answering for an id (without one, the admission path answers `route_disabled`). `Runtimes.llm` is required
  (Go dereferences it unguarded in most routes). `Memory` may be absent: the list then says unified with
  capacity 0. `installModel` is new, for tests: a stand-in for `install.model`.
- **Placement**: Go's `*runtime.HostPlacement` is `Placement` (`deviceId`, `request`). `storedPlacement`
  reads the stored choice keeping NULL layers absent, as Go's `*int` nil. The runtime unit's
  `hostPlacement.request` turns NULL into 0, so the gateway should give this unit `storedPlacement`.
- **Int fields** in request bodies (`unmarshalFields`) are checked against their literal, as
  `json.Unmarshal` into an `int`: `4096.0` and `4.096e3` are refused, and so is a value past int64. One
  past 2^53 that still fits an int64 is clamped to the largest safe integer, which every range check
  (context size, GPU and CPU expert layers) refuses as Go refuses the exact value.
- **Saved operations** are read with `JSON.parse`: keys match exactly, where Go's struct decoding also
  matches them case-insensitively.
- **Queries** are read with `URLSearchParams`; `url.Values` drops a pair with a bad escape where this keeps it.

## Left undone

- Wiring into the gateway: the route table (`routes.go`: patterns, permissions, audit descriptions), the
  `Library`, the stored placement, `AdmissionAPI` (the records unit), `importedTask`, and calling
  `stopManagement` on shutdown belong to the gateway unit. The Effect gateway's database is `query_only`;
  the management writes need the writable store the gateway unit opens.
