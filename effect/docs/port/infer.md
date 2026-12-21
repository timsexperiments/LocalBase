<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: infer

`internal/gateway/infer` (about 4.8k lines of Go): every `/v1` inference route and `/v1/models`. The chat slice's
`src/inference` (`Chat.ts`, `sse.ts`, `usage.ts`, `validate.ts`) is gone; its job is done by
`src/gateway/infer`, and `src/gateway/routes.ts` serves the new handlers.

## Ported

| Go                                                   | Effect                                 | Notes                                                                                                                                                                                                                 |
| ---------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `relay.go` `Handler`, `Options`                      | `src/gateway/infer/handler.ts`         | `Handler` (limits, `capabilities`, `hasCapability`, `fit`), `Options`, the runtimes as the routes use them (`LLMRuntime`, `ServiceRuntime`, leases), `CurrentRequestId`, `leased` (the request's resource scope)      |
| `relay.go`                                           | `src/gateway/infer/relay.ts`           | `relay` (event streams and checked JSON), `backendCall` (the `localbase.backend.inference` client span), `relayUpstreamError`, `validResponse`, `readLimited`, `runtimeError`                                         |
| `relay.go` `relaySSE`, `idleReader`                  | `src/gateway/infer/sse.ts`             | `relaySSE` over a `Read`/`Write` pair, `bodyRead` (the idle limit after the first byte), `firstObject` (Decode's first value), `normalizeReasoning`, `idleText`                                                       |
| `relay.go` `inference`                               | `src/gateway/infer/telemetry.ts`       | `Inference`: the `localbase.inference` span, metrics, the usage note, run hooks, `inference.completed`; `logAdmissionRejection`                                                                                       |
| `validate.go`                                        | `src/gateway/infer/validate.ts`        | `Checker`, `validateChat`, `validateEmbeddings`, `validateDecision`, `validateImageGeneration`, `imageTuning`, the limits                                                                                             |
| `chat.go`                                            | `src/gateway/infer/chat.ts`            | `chat`, `embeddings`, `systemone`, `inferLLM`, `prepareChat`, `anchorPattern(s)`, `toolParam`; structured output `prepare` before and `outcome` after (502 `structured_output_validation_failed`)                     |
| `images.go`, `imageseed.go`                          | `images.ts`, `imageseed.ts`, `form.ts` | `imageGeneration`, `imageEdit` (mediacheck PNG/JPEG checks), `promptWithTuning`, `imageSeedFromPNG`, `annotateImageSeeds`; `form.ts` is Go's `multipart.Writer`, `%q`, and `json.Marshal` without HTML escaping       |
| `audio.go`                                           | `src/gateway/infer/audio.ts`           | `transcription` (also `/v1/audio/translations`), the transcript normalisation and checks                                                                                                                              |
| `speech.go`                                          | `src/gateway/infer/speech.ts`          | `speech`, `validateSpeech`, `wavSamples`, `wavHeader`, crispasr and tts-server backends (busy retry)                                                                                                                  |
| `video_contract.go`, `video_input.go`                | `videoContract.ts`, `videoInput.ts`    | `validateVideoCreate`, `qualifiedVideoInput`, `videoProfileMismatchMessage`, `projectVideoJob`, `videoJobStatus`, `validVideoInput`, `decodeCanonicalBase64`, the PNG and WAV checks                                  |
| `videos.go`                                          | `src/gateway/infer/videos.ts`          | `videoCreate` (JSON or multipart), `videoJob` (status, delete, content, cancel), `videoOwner`, the terminal log and usage hook                                                                                        |
| `models.go`                                          | `src/gateway/infer/models.ts`          | `servedModels`, `listModels`, `retrieveModel`, `permissionFor`, `pathUnescape`                                                                                                                                        |
| `gateway/server.go` `inferOptions`, `readreports.go` | `src/gateway/infer/service.ts`         | `Inference` service over `LlmManager`, the catalog, the store and the settings; `reportReads` (`X-Localbase-Warning` and `models.read-failed`)                                                                        |
| `gateway/routes.go` (the infer rows)                 | `src/gateway/routes.ts`                | all infer routes with Go's permissions; `guarded` now provides `CurrentPrincipal`, the middleware `CurrentRequestId`; 405s for the POST routes; route labels for `/v1/models/{model...}` and `/v1/videos/{job_id}...` |

Outbound trace context follows `docs/port/otlp.md`: backend calls go through `localhttp`'s `makeFetch` (no proxy, no
redirect), not Effect's `HttpClient`, so there is no `b3` and no Effect propagation. With an exporter the
`localbase.backend.inference` client span's `inject` headers (`traceparent`, `tracestate`) are sent; without one the
caller's own `traceparent`/`tracestate` pass through, as in Go.

## Tests

| Go test                                                        | Bun test                            | Cases                                                                                                                                                                                                                    |
| -------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `gateway_test.go` TestAnchorPattern                            | `test/gateway/infer/units.test.ts`  | all 5                                                                                                                                                                                                                    |
| `video_status_test.go`                                         | `units.test.ts`                     | all 3 states                                                                                                                                                                                                             |
| `validation_limits_test.go`                                    | `units.test.ts`                     | both                                                                                                                                                                                                                     |
| `imagecheck_test.go`                                           | `units.test.ts`                     | TestPromptWithTuning (4 exact strings), TestWAVSamples (4)                                                                                                                                                               |
| `studio_api_test.go`                                           | `units.test.ts`                     | imageSeedFromPNG (8), annotateImageSeeds (4)                                                                                                                                                                             |
| `parsers_fuzz_test.go`                                         | `units.test.ts`                     | every seed of the four fuzz targets, run once (no fuzz engine in `bun test`)                                                                                                                                             |
| `run_limits_test.go`                                           | `test/gateway/infer/sse.test.ts`    | all 5; the heap test is adapted (below)                                                                                                                                                                                  |
| `relay_idle_test.go`                                           | `sse.test.ts`                       | both, plus an idle stream after its first byte is ended                                                                                                                                                                  |
| `video_test.go` TestVideoGolden                                | `test/gateway/infer/video.test.ts`  | requests, inputs, models, projections, from the same `internal/gateway/infer/testdata/video.json`                                                                                                                        |
| (the chat slice's `test/sse.test.ts`, `test/validate.test.ts`) | `sse.test.ts`, `validate.test.ts`   | moved to the new modules                                                                                                                                                                                                 |
| (new)                                                          | `test/gateway/infer/review.test.ts` | `strconv.ParseFloat` (hex floats, underscores, range errors), `strings.TrimSpace` (U+0085, U+FEFF), `relayUpstreamError`'s case-insensitive keys and merged `error`, a failed client write                               |
| (new)                                                          | `test/gateway/infer/routes.test.ts` | the handlers over HTTP with a fake LLM runtime and a fake backend on a port the system picks: JSON and streamed chat, lease release, trace pass-through, embeddings, `/v1/models` list and retrieve, 501s, video 404/405 |

`test/gateway.test.ts` and `test/telemetry.test.ts` (the whole gateway against the fake llama-server) pass unchanged
on the new handlers.

The heap test runs a 64 MiB stream (Go: 256 MiB) and allows 16 MiB of growth (Go: 8 MiB) measured with
`Bun.gc(true)` and `heapUsed`: JavaScriptCore's heap is coarser than Go's `HeapAlloc`, and 256 MiB makes the test slow
without showing more.

## Deliberate differences

- **Numbers.** Request bodies are re-encoded for the backend from JS numbers: an integer past 2^53 loses precision
  where Go's `json.Number` keeps its text (httpx lists the same difference).
- **Video content** is read into memory and sent with the artifact's recorded length; Go copies the open file. An
  artifact is at most 64 MiB (the job manager's limit).
- **`input` in a multipart video request** is decoded with httpx's `decodeBody` (Decode, then More), which is Go's
  check up to `More`'s treatment of a stray `]`/`}`.
- **Unmatched `/v1/videos/...`** paths and job ids that fail `^[0-9a-fA-F-]{36}$` answer what the Effect gateway's
  catch-all answers (404 `not_found`), before the guard. Go answers its `unmatched`: 401 to a caller without a
  credential when auth is on, else 404 `route_disabled`. Both answers belong to the gateway unit's catch-all: every
  other unmatched path in the Effect gateway answers 404 `not_found` too, and Go's answer needs the credential
  resolution (API key or browser session) behind `Unmatched`, which the Effect `Auth` service does not offer yet
  (it has only `require`). Answering Go's way for /v1/videos alone would make the gateway disagree with itself; the
  gateway unit should switch the catch-all and these paths together.
- **A client that goes away mid-stream.** In Go the request context is cancelled and the next upstream read fails
  (`request_aborted`), or, if a write fails first, `response_cancelled`. In the Effect gateway the response stream
  is interrupted, and the relay records `request_aborted` from its interrupt handler, so the read never sees a
  cancelled context (`ReadFailure` has no `aborted` kind). A write into a stream whose queue is already done
  returns false and ends the relay as `response_cancelled`, as Go's failed write does.
- **memoryGB** is `os.totalmem()` rounded to whole GiB, as gatewayrun rounds `SystemCapacity`. Go takes the capacity
  from the memory host, which a lab host override (`LOCALBASE_LAB_HOST_FILE`) can change; the Effect `LlmManager` also
  uses `totalmem()` for its own figure.
- **Key folding** in `relayUpstreamError` is `toLowerCase` (`models/gojson.ts`), not Go's `EqualFold` with
  simple Unicode folding: a key spelled with U+017F (long s) or U+212A (Kelvin sign) matches in Go only.

## Not done

- **Media runtimes in the Effect gateway.** The routes for speech, transcription, images, image edits and videos are
  ported and tested at the handler level, but the Effect gateway does not build the stt, tts, image and video
  `Service`s, the video job `Manager` or the voice store (`gatewayrun` wiring, which belongs to the gateway unit
  with the runtime manager that would start them). Until it does, those routes answer 501 `route_disabled` (Go's
  answer for a runtime that isn't configured). A user moving from Go to this build on the same root sees speech,
  transcription, images and videos disabled. `Inference.layer` does open the model `Library` (as gatewayrun does,
  with the accelerator probe and staging prune of `library.Open`), so `/v1/models` lists imported LLMs and chat,
  embeddings and systemone reject a model imported for another task with Go's 400. Serving an imported model is the
  Effect `LlmManager`'s job (runtime unit): it builds the LLM manager without the library's gate, so it resolves
  catalog models only so far.
- **Usage recording.** The handlers set the usage note through `CurrentRecorder` and call the run hooks
  (`CurrentRunHooks`), but the Effect gateway does not provide a recorder or hooks yet (the usage unit's wiring), so
  nothing is recorded per request.
- **Fuzzing.** Only the fuzz seeds run.
