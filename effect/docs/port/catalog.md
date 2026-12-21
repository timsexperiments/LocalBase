<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: catalog

The model catalog (`internal/catalog`): built-in specs, the remote feed (`LOCALBASE_CATALOG_FEED_URL`), user entries
under `<root>/catalog.d/`, former built-in entries, feed annotations and the feed generator.

## Ported

| Go                                                               | Effect                       | Shape                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `catalog.go` (Spec, decoding), `profiles.go`, `video_refusal.go` | `src/catalog/spec.ts`        | `Spec` (= `SpecFields` + `Provenance`), runtime profile types, `decodeStrict`, `decodeSpec` (Results), `SpecDecodeError`, `describeDecodeError`, `specJson`/`marshalSpec` (Go's `json.Marshal`), `SPEC_KEY_ORDER`, `LAUNCH_SHAPED`; helpers `name`, `primary`, `projector`, `hasCapability`, `isDecision`, `isEmbedding`, `qualified`, `userControlled`, `artifactSize`, `totalArtifactBytes`, `videoRefusal`, `videoRunsAnywhere`, … |
| `catalog.go` (Catalog, layers, user dir)                         | `src/catalog/catalog.ts`     | `Catalog` class (`byId`, `all`, `models`, `diagnostics`, `annotations`, `replace`, `annotationFor`, `plannableFeedPeaks`, `appliedFeedMarks`, `effectiveUnsupported`, `annotationSummaryFor`, `annotationsForRepo`, `recipeAnnotation`); Effects `load`, `loadLayers`, `loadWithFormer`; `composeLayers`, `readUserLayer`, `primaryKey`, `builtInCatalog`, `CatalogLoadError`                                                         |
| `annotations.go`                                                 | `src/catalog/annotations.ts` | `parseAnnotations`, `annotationJson`, `summarizeAnnotation`, `huggingFaceRepoOf`, `CAPABILITY_IDS`, `CAPABILITY_LABELS`, `whatwgUrl`                                                                                                                                                                                                                                                                                                  |
| `feed.go`                                                        | `src/catalog/feed.ts`        | `parseFeed` (Result), `feedChecksum`, `feedUrlProblem`, `feedSettings` (pure) / `readFeedSettings` (Config), `writeFeedSettings`, `readRemoteLayer`, `loadRoot`, `refreshFeed`, `status`, `builtInIds`, `FeedError`, the constants                                                                                                                                                                                                    |
| `former.go`                                                      | `src/catalog/former.ts`      | `formerEntry`, `formerIds`, `adoptFormerEntries` (Effect), `missingFormerIds`, `usesReferenceMeasurements`, `FORMER_ENTRY_HINT`, `formerAdoptionLogPath`                                                                                                                                                                                                                                                                              |
| `user.go`                                                        | `src/catalog/user.ts`        | `userEntryPath` (Result), `writeUserEntry`, `removeUserEntry` (Effects), `UnsafeEntryNameError`                                                                                                                                                                                                                                                                                                                                       |
| `download.go`                                                    | `src/catalog/download.ts`    | `downloadUrl`, `goPathEscape`; Effects `requiredBytes`, `installation` (Go's `Spec.Installation`)                                                                                                                                                                                                                                                                                                                                     |
| `feedgen.go`                                                     | `src/catalog/feedgen.ts`     | `renderFeeds(measurementsJson, dataDir)` (Effect)                                                                                                                                                                                                                                                                                                                                                                                     |
| `scheduler.go`                                                   | `src/catalog/scheduler.ts`   | `makeFeedCheck` (one check, logging as Go does), `feedScheduler` (check now, then hourly; fork it scoped), `feedUrlForDiagnostics`                                                                                                                                                                                                                                                                                                    |
| (embed)                                                          | `src/catalog/builtin.ts`     | the built-in and former entries                                                                                                                                                                                                                                                                                                                                                                                                       |
| (service)                                                        | `src/catalog/service.ts`     | `CatalogService` (its value is the `Catalog`): `layer` (built-in), `layerRoot(root)`, `layerGateway` (root from `GatewayConfig`), `layerRootScheduled(root)`, `fromCatalog`                                                                                                                                                                                                                                                           |

The old `src/catalog/Catalog.ts` (a `Catalog` service over `catalog/feed-v2.json`) is gone. Its callers now use
`CatalogService` and the spec helpers: `http/Routes.ts` (`name(spec)`, capability ids), `inference/Chat.ts`
(`hasCapability`), `runtime/LlmRuntime.ts` (`primary`; it now provides `CatalogService.layerGateway`, the served root's
catalog as Go's gateway loads it, instead of the feed's models), `runtime/Plan.ts` (`Spec`).

## Go tests ported

All of them, under `test/catalog/`:

- `catalog.test.ts`: `catalog_test.go` (built-in decodes strictly, user layer), `download_test.go`,
  `video_refusal_test.go` (3). Plus the decoder's Go error texts (checked against Go 1.26), validation messages,
  json.Marshal output, user-layer diagnostics, `installation`/`requiredBytes`, and that the embedded entries are the
  data files.
- `feed.test.ts`: `feed_test.go` against `internal/catalog/testdata/feed.json` (parse, annotations, URL problems,
  application to the built-in catalog), `feed_guard_test.go` (redirects judged, deep nesting refused),
  `feedgen_test.go` (`renderFeeds` reproduces `catalog/feed.json` and `catalog/feed-v2.json` byte for byte). Plus
  settings, the cache files, refresh outcomes (fresh, 304, failure keeps the cache, not-a-root writes nothing, too
  large) and status, against a local `Bun.serve` on port 0.
- `urls.test.ts`: URL verdicts (`FeedURLProblem`, `whatwgURL`, `HuggingFaceRepoOf`, `FeedURLForDiagnostics`)
  for 51 inputs, as the Go build gave them.
- `collision.test.ts`: all of `file_collision_test.go`, plus remote-entry diagnostics.
- `former.test.ts`: all of `former_test.go` and `former_refused_test.go`, plus user entry write/remove.
- `scheduler.test.ts`: `scheduler_test.go` (diagnostic URL, one warning for a failed check, nothing for the same
  failure again).

Not ported: `TestLiveUserCatalogDecodes` (skipped in Go unless `LOCALBASE_TEST_CATALOG_D` is set).

## Deliberate differences

- **Built-in data**: Go embeds `internal/catalog/data`. Here the entries come from `catalog/feed-v2.json`, which is
  generated from those files (built-in entries in order.txt order, then former ones), plus both `order.txt` files
  to split them; all three are static imports that `bun build --compile` embeds. A test holds the feed to the data
  files, so an edit to the data without regenerating the feed fails `bun run check`.
- **Decoding**: the field table reproduces encoding/json with `DisallowUnknownFields` (zero values, first error in
  document order with top-level keys sorted, case-insensitive key match, `Capability`'s two forms). Differences: an
  integer field takes a JSON number whose value is an integer (Go refuses `1e3` and `1.0` by their text); the type
  of an anonymous struct is named `struct {...}` in error text; a missing `capabilities` marshals as `[]` (Go:
  `null`).
- **Error text**: a user file that is not JSON is reported with JavaScriptCore's parse message (Go: its scanner's),
  and file system errors as `op path: reason` with Go's reason for the common errnos. A failed feed download says
  Bun's reason where it is not a netguard refusal (e.g. a refused connection); a timeout says
  `context deadline exceeded` as Go does.
- **URLs**: every URL verdict (feed URL problems, recipe `repositoryUrl`, Hugging Face repos, GitHub downloads,
  diagnostic URLs) uses Go 1.26's `url.Parse`: `obs/goUrl.ts` plus `parseUrl` in `annotations.ts`, which adds the
  host rules `goUrl.ts` leaves out (`[` only first, bracketed hosts must be IPv6, one colon in an http(s) host).
  WHATWG's parser is not consulted, since it disagrees both ways (`%zz`, `ex%41mple.com`, port 99999, `127.1`).
  `urls.test.ts` holds rows produced by the Go build. The rules belong in `obs/goUrl.ts`; they live here so this
  unit does not edit obs's module.
- **Effects**: loading, refresh, status, settings writes, adoption and user entry writes are Effects; the feed URL
  environment variable is read through `Config`. Go's `*Catalog` with a mutex is a class whose `replace` swaps the
  contents (JS has one thread). Go's `StartFeedScheduler` with a stop channel is `feedScheduler`, interrupted with
  its fiber; its logs are Effect logs annotated with `event`, `category`, `component`, `runtime` and an
  `attributes` group.
- **Fetch**: the feed is fetched with `netguard.makeFetch` (allowing the feed's own host) and redirects are followed
  by hand so each target passes `feedUrlProblem` before it is requested (at most 20), as Go's `CheckRedirect`. The
  target is judged as written (an absolute Location as is, `//host/...` with the current scheme, a relative one
  keeps the current URL), not as WHATWG resolves it. A Location Go cannot parse fails with
  `failed to parse Location header "..."` without Go's trailing parse error. A body that breaks off is
  `The feed download failed (...)`, as Go. A failed `mkdir` of the cache directory is ignored as Go ignores
  `MkdirAll`'s error; the write after it reports the problem (quietly for `state.json`, as
  `The feed could not be cached (...)` for `feed.json`), so a broken `cache/` never ends the scheduler's fiber.

## Left undone

- Nothing in the unit's Go code. Wiring for the gateway (starting `feedScheduler`, the admin API over `status`,
  `writeFeedSettings`, `writeUserEntry`, `removeUserEntry`) and the CLI belongs to the units that own them.
