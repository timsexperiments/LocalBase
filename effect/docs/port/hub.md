<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: hub

Hugging Face discovery (`internal/hub`), model metadata and its wording (`internal/meta`), and the library of
models with its import jobs (`internal/library`).

## Ported

| Go                                    | Effect                          | Shape                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hub/hub.go` (references, files, ids) | `src/hub/reference.ts`          | `HubError` (message and code), `InvalidRepoError`, `Reference`/`referenceJson`, `parseReference` (pure `Result`), `validRepoId`, `lfsFiles`, `quantOf`, `auxiliaryGGUF`, `slug`, `modelIdFor`, `sizeOf`, the quant preference lists and patterns                                                                                             |
| `hub/hub.go` (classification)         | `src/hub/classify.ts`           | `likelyKind`, `license`, `commercialStatus`, `isDecisionRepository`, the pipeline and LoRA rules, `ADDABLE_KINDS`, `PUBLIC_ENDPOINT`                                                                                                                                                                                                         |
| `hub/hub.go` (file choice)            | `src/hub/choices.ts`            | `entryChoices` (pure `Result`), `selectFile`, `shardsOf`, `selectProjector`, `takenFilenames`                                                                                                                                                                                                                                                |
| `hub/client.go`                       | `src/hub/client.ts`             | `Client` (`endpoint` from Config `HF_ENDPOINT`, `getJSON` with the ten-minute cache and the offline fallback, `modelInfo`, `search`, `writeCache`), `cachePath`, `ModelInfo`/`parseModelInfo`, `isGated`, `Hit`/`parseHits`, `repoUrl`; requests go through netguard's guarded fetch, codes `hub_auth_required` and `hub_rate_limited`       |
| `hub/entry.go`                        | `src/hub/entry.ts`              | `generateEntry` (pure `Result`), `Entry`/`entryJson`, `vPrediction`, `pipelineTemplate`                                                                                                                                                                                                                                                      |
| `hub/discovery.go`                    | `src/hub/discovery.ts`          | `discover` (four previews at a time), `previewFor`, `previewRepository`, `catalogNotes`, `withFeedMarks`, `annotationForFile`, `catalogOwner`, `addFromHub` (writes through catalog's `writeUserEntry`), `ConflictError`                                                                                                                     |
| (package API)                         | `src/hub/hub.ts`                | re-exports                                                                                                                                                                                                                                                                                                                                   |
| `meta/meta.go`                        | `src/meta/meta.ts`              | `project` (Effect: `{model, problems}`), `Model`/`modelJson` (Go's key order, omitempty, sorted map keys), `features`, `kindCapabilities`, `tier`, `feedOf`, `query`/`queryWithText`, `recommend`, `MEASUREMENT_HARDWARE`                                                                                                                    |
| `meta/labels.go`                      | `src/meta/labels.ts`            | the label maps, `capabilityLabel`, `formatGB`, `formatFileSize`, `formatTokens`, `describeLaunchShape`, `describeFit`, `describeMismatch`, `detailLines`, `feedAnnotationLines`, `describeMemoryBasis`, the planning-minimum texts                                                                                                           |
| `library/library.go`                  | `src/library/library.ts`        | `open` (Effect: backends, device id, refresh, prune staging), `Library` (`refresh`, `entries`, `imported`, `get`, `inspect`, `selection`, `setBackend`, `resetBackend`, `saveImport`, `addDefinition`, `deleteImported`, `gate`/`gateFor`, `logNote`, `preview`, `selectionKey`, the import calls), `NotFoundError`, `LibraryError`, `Entry` |
| `library/jobs.go`                     | `src/library/jobs.ts`           | `Jobs` (`prepareImport`, `publishImport`, `importLimits`, `start`, `cancel`, `stop`, `job`, `reclaim`, `remember`/`trim`/`ids`), `Job`/`marshalJob`, `ImportsBusyError`, `ImportRunningError`, `MAX_ACTIVE_IMPORTS`, `KEPT_FINISHED_IMPORTS`, test `hooks`                                                                                   |
| `library/installed.go`                | `src/library/installed.ts`      | `installed`, `looseModelFile`                                                                                                                                                                                                                                                                                                                |
| `library/chat_candidates.go`          | `src/library/chatCandidates.ts` | `chatCandidates`, `installedBytes`, `ChatCandidate`                                                                                                                                                                                                                                                                                          |

## Go tests ported

Every test function in the three packages.

- `test/hub/hub.test.ts`: `TestHubGolden`, `TestDiscoveryGolden`, `TestDiscoverGolden` and `TestFixturesPinned`
  against Go's `internal/hub/testdata` (served from a loopback `Bun.serve` by the hash of each public URL),
  `TestAModelIDThatIsntARepositoryIsRefused` (all eight cases), `TestARenamedRepositoryKeepsItsNewName`,
  `TestHubRedirectIsJudged`, `TestCacheWriteRefusalIsLogged`, plus a test of the cache, the stale fallback and the
  429 code.
- `test/meta/meta.test.ts`: `TestDescribeLaunchShapeNamesABackend`, `TestTier`, `TestRecommend`,
  `TestProjectReportsAFailedPeakRead`, plus tests of the query filters and sorts, the wording, mismatches, and the
  JSON key order of `models show`.
- `test/library/library.test.ts`: `TestInstalledBytes`, `TestLooseModelFiles`, `TestChatCandidates`,
  `TestAddAndDeleteADefinition`, `TestAQuestionDownloadsNothing`, `TestALaunchsDownloadStopsWithTheLaunch`,
  `TestLaunchDownloadNotesReachTheLog`, `TestAPreviewSizesMissingFilesAsTheyWillBe` (against the ported runtime
  `Service`).
- `test/library/jobs.test.ts`: all of `jobs_test.go` and `publish_test.go`, including `TestKilledWhilePublishing`
  (its `TestPublishKillHelper` is `test/library/fixtures/publishKill.ts`, run as its own Bun process that kills
  itself with SIGKILL at each publishing step).

The test sources differ from Go's in one way: Bun sets `Content-Length` from the body it actually sends, so the
gated source answers the size probe with `206` and `Content-Range`, and the slow source streams its probe so it
has no length. The plans the import resolves are the same as Go's.

## Deliberate differences

- **Effects and errors**: everything that touches the network, the disk, the store or the environment is an
  Effect. Pure logic (`parseReference`, `entryChoices`, `generateEntry`, `previewFor`) returns `Result`. Expected
  failures are typed (`HubError`, `InvalidRepoError`, `ConflictError`, `NotFoundError`, `LibraryError`,
  `ImportsBusyError`, `ImportRunningError`).
- **Logging**: Go's optional `*slog.Logger` fields (`Library.Log`, `Client.Log`) are gone. Every line goes to the
  Effect logger with the same event names and fields. For that reason `TestCancelWithNoLogWhenItCouldNotRemoveTheFiles`
  checks only the job's detail.
- **Config**: `HF_ENDPOINT` is read through `Config` when a request is made.
- **Import jobs**: each job is a fiber forked with the caller's context, plus a supervisor fiber that enforces the
  deadline. Go's context cancel is a fiber interrupt. A job ended by a shutdown reads `context canceled`, as Go's
  does. The publish step runs uninterruptibly under the root's lease, and waiting for a busy root can still be
  interrupted. `Job.started` is epoch milliseconds, and `marshalJob` writes it as RFC 3339 in local time with
  millisecond precision (Go writes nanoseconds).
- **Gate**: when the chosen backend is gone or was never chosen, the target carries a placeholder definition with
  the backend id. Go's target has a nil backend. The answer's `missing` error comes first in both.
- **Hub cache**: the cache file embeds the response body exactly as received. Go's `json.RawMessage` compacts it.
  Reading the cache gives the same value either way.
- **Import failures**: a job that ends with a defect (a bug) reports the defect's message as its error. Go has no
  defects. Only an interruption with no failure reads `context canceled`. When a leftover import directory
  cannot be removed, the failure is a `FileSystemError` carrying Bun's text (for example `ENOTEMPTY: directory
  not empty, rm '<dir>'`), where Go's `os.RemoveAll` names the entry it could not unlink.
- **addDefinition** returns the stored model with origin `import`. Go changes the caller's model instead. Models
  are immutable values here, so `imports add-definition` should print the returned model.

## Left undone

Nothing in the three packages. The callers are other units and are not wired to these modules yet:
`internal/gateway` (admin `models/discovery.go`, `imports.go`, `management.go`, `metadata.go`; `infer/models.go`,
`relay.go`; `config.go`), `internal/gatewayrun/run.go`, `internal/web` (`chat.go`, `discover.go`, `imports.go`,
`models.go`, `web.go`), and `cmd/localbase` (`connect.go`, `diagnostics.go`, `doctor.go`, `hubcmd.go`,
`imports.go`, `models.go`, `placement.go`).
