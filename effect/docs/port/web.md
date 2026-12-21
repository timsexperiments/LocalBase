<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: web

The browser UI (`internal/web`): Go's html/template pages, the static JS, CSS, fonts and brand files, and
the handlers behind `/` and `/app/`. The gateway mounts the UI at `/`, `/app` and `/app/`. Both builds use the same templates and static assets.

## Ported

| Go                                                 | Effect                                    | Shape                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text/template`, `html/template` (stdlib)          | `src/web/template/*.ts`                   | Go's template language, rebuilt: `parse.ts` (lexer and parser, trim markers, define/block, else-chains), `exec.ts` (`Templates`: `lookup`, `execute`, Go's builtins, truth rules), `values.ts` (typed content `HTML`/`JS`/`URL`/`HTMLAttr`/`CSS`/`JSStr`/`Srcset`, fmt's `%v` and `Sprintf`, `toFixed` with Go's round-half-even), `context.ts`, `escape.ts`, `escapers.ts` (html/template's contextual escaper: the context state machine, derived templates per context, text-node edits, every escaper) |
| `//go:embed static templates`                      | `src/web/assets.ts`, `src/web/embed.d.ts` | `STATIC_FILES` (each file imported `with { type: "file" }`, so `bun build --compile` embeds it), `TEMPLATE_FILES` (each template imported `with { type: "text" }`), `THEME_CSS`                                                                                                                                                                                                                                                                                                                            |
| `web.go`                                           | `src/web/core.ts`, `src/web/ui.ts`        | `Deps`, `APIResult`, `LLMView`; `UI` (`need`, `mutating`, `uploading`, `caller`, `render`, `fragment`, `call`, `apiCall`, `asset` with the immutable cache and the gzip cache, `readHost`, `hostName`, `memoryView`, `memoryStrip`, `noAccess`); `assetVersion`, `staticFile`, `versionOf`, `stylesheetURL` (Go's `StylesheetURL`), `themeColor`, `PAGES`, the template funcs; `makeUI` (Go's `New`): the ServeMux patterns with Go 1.22's precedence, 404 and 405, the security headers on every answer   |
| `csrf.go`                                          | `src/web/core.ts`                         | `csrfSecret` (`runtime/ui-csrf.key`, 0600), `csrfFor`, `csrfToken`, `csrfValid`, `sameOriginUI`                                                                                                                                                                                                                                                                                                                                                                                                            |
| `localsignin.go`                                   | `src/web/core.ts`                         | `renderLocalSignIn` with the CSP hash of the redeem script, and `loginHelp`, `loginOnce`, `loginExpired`, `loginTooMany`, `loginWrongAddress`, `loginBusy`, `loginUnavailable`, each returning a `Response` (auth's `LoginPages`)                                                                                                                                                                                                                                                                          |
| (net/http)                                         | `src/web/http.ts`                         | `Req` (Go's `*http.Request`: query, form parsing with a limit, cookies, path values), `Res` (a recorded `ResponseWriter`: headers fixed at `writeHeader`, content sniffed on the first write), `httpError`, `notFound`, `redirect` (http.Redirect's body), `cleanPath`, `pathEscape`, `queryEscape`                                                                                                                                                                                                        |
| `gauge.go`, the template funcs, `choice.go`        | `src/web/funcs.ts`                        | `gaugeSegments`, `gibText`, `stripWord`, `memoryRows`, `stripAdvice`, `computerName`, `personKey`, `section`, `sizeText`, `usesText`, `aboutGib`, `mayNotFitText`, `mayNotFitDetail`; `recommendedChoice`, `orderedChoices`, `lowQualityQuant`, `qualifiedCatalogMatch`, `modelIdentity`                                                                                                                                                                                                                   |
| `welcome.go`                                       | `src/web/home.ts`, `src/web/welcome.ts`   | `home`, `notFound`, `stripFragment`; `welcome`, `welcomeChoose`, `welcomeGet`, `welcomeGetting`, `welcomeProgress`, `withForecast`, `chooseFrom`, `downloading`, `paceLeft` (Go's `installPace.left`), `installFailure`, `installWords`, `loadPage`                                                                                                                                                                                                                                                        |
| `chat.go`                                          | `src/web/chat.ts`                         | `chat`, `chatDefault`, `chatModels`, `defaultChoiceJSON`                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `models.go`                                        | `src/web/models.ts`                       | `library`, `running`, `unload`, `details` (the backend and placement panels come through the `detailsParts` hook, which `imports.ts` fills), `catalogRows`, `taskFilter`, `matchesTask`, `presentTasks`, `task`, `installedBytes`, `hasChatModel`, `freeDisk`                                                                                                                                                                                                                                              |
| `settingspage.go`, `defaults.go`, `updatecheck.go` | `src/web/settings.ts`                     | `settings`, `hfToken`, `computerNameSave`, `defaultModels`, `updateCheck`                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `usagepage.go`                                     | `src/web/usage.ts`                        | `usagePage`, `usageChange`, `usageData`, `figures`, `groupDigits`, `approxMs`, `usageWho`, `USAGE_NOTE_LINE`                                                                                                                                                                                                                                                                                                                                                                                               |
| `connect.go`                                       | `src/web/connect.ts`                      | `connectPage`, `connectKey`, `connectData`, `connectBases`, `pageBaseURL`, `connectModels`, `CONNECT_PRESETS`, `NO_AUTH_KEY`                                                                                                                                                                                                                                                                                                                                                                               |
| `admin.go`                                         | `src/web/admin.ts`                        | `admin`, `adminAccess`, `adminKeys`, `adminData`, `pickerGroups`, `formPermissions`, `accessStateOf`, `keyStatus`, `adminSections`, `userViews`, `roleViews`, `inviteRoles`, `editRegistration`, `callerEmail`                                                                                                                                                                                                                                                                                             |
| `studio.go`                                        | `src/web/studio.ts`                       | `studio`, `studioTool`, `studioTile`, `labRedirect`, `toolAvailable`, `installedOnly`, `decisionModels`, `STUDIO_TOOLS`                                                                                                                                                                                                                                                                                                                                                                                    |
| `lab.go`                                           | `src/web/lab.ts`, `src/web/multipart.ts`  | `ResultStore` (count, byte, per-person and age bounds), `results`, `ownerOf`, `labModels`, `lab`, `labOutcome`, `labImage`, `labTranscribe`, `labResult` (with `serveContent`), `labVoiceOptions`; `multipartBody` (Go's `multipart.Writer` layout)                                                                                                                                                                                                                                                        |
| `labruns.go`                                       | `src/web/labruns.ts`                      | `LabRun` and `decodeRun` (an error code may be a number), `LabNotes` (capped, each note collected once under a semaphore), `labStart`, `labItem`, `labRuns`, `labRunGet`, `labRunRender`, `labRunStop`, `labRunRemove`, `labRunsClearLost`, `caption`                                                                                                                                                                                                                                                      |
| `labimage.go`                                      | `src/web/labimage.ts`                     | `IMAGE_SHAPES`, `IMAGE_LOOKS`, `IMAGE_CHANGES`, `imageBody`, `editBody`, `imageEdits`, `imageSize` (PNG/JPEG), `imageForm`, `startImages`, `labImageAgain`                                                                                                                                                                                                                                                                                                                                                 |
| `labspeech.go`                                     | `src/web/labspeech.ts`                    | `splitScript`, `parseWAV`, `joinWAV`, `shapeEdges`, `wavePeaks`, speech jobs (`startSpeech`, `labSpeechStatus`, `labSpeechStop`, `labSpeechRemove`), `labVoices`, `labVoicePreview`                                                                                                                                                                                                                                                                                                                        |
| `labtranscript.go`                                 | `src/web/labtranscript.ts`                | `transcriptSRT`, `transcriptVTT`, `subtitleTime`, `labTranscriptExport`, `TRANSCRIPT_LANGUAGES`, `sttModels`                                                                                                                                                                                                                                                                                                                                                                                               |
| `labvideo.go`                                      | `src/web/labvideo.ts`                     | `labVideo`, `startVideo`, `labVideoAgain`, `labVideoStatus`, `labVideoCancel`, `labVideoRemove`, `labActive`, `labVideoContent` (fetched once, then served by range), `videoItems`                                                                                                                                                                                                                                                                                                                         |
| `voicespage.go`                                    | `src/web/voices.ts`                       | `voicesPage`, `voiceCreate`, `voiceRename`, `voiceDelete`, `voiceAudio`                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `search.go`                                        | `src/web/search.ts`                       | `searchModels`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `discover.go`                                      | `src/web/discover.ts`                     | `getModels`, `discoverPreview`, `discoverAdd`, `discoverRecipe`, `FIT_LABELS`, `compactCount`, `safeID`                                                                                                                                                                                                                                                                                                                                                                                                    |
| `imports.go`                                       | `src/web/imports.ts`                      | `importPage`, `resolvePlan`, `importResolve`, `importStart`, `importJob`, `importCancel`, `backendPanel`, `backendsPage`, `customChoice`, `auditBackendChoice`; fills the Details page's `detailsParts` hook                                                                                                                                                                                                                                                                                               |
| `placement.go`                                     | `src/web/placement.ts`                    | `placementData`, `placementPost`, `splitLines`                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Routes in `makeUI`: every route of `web.go` (including the exact trailing-slash home route), with the upload limits of Go's: 26 MiB for a
transcription, the video form's limit plus 64 KiB, 13 MiB for a voice. `Req.multipartForm` reads an upload
under the route's limit.

## Go tests ported

- `test/web/template.test.ts`: the engine against Go itself. `testdata/gotemplate/main.go` runs Go's
  html/template on `testdata/template-cases.json` (generated by `gen-cases.ts`: generic contexts plus every
  real page's `layout` and local sign-in) and writes `template-go.json`; all 96 cases match byte for byte.
  Regenerate with `go run ./effect/test/web/testdata/gotemplate effect/test/web/testdata/template-cases.json > effect/test/web/testdata/template-go.json`
  from the worktree root.
- `test/web/web.test.ts`: `web_test.go` (VendorPins, TemplatesParse), `csrf_test.go`, `theme_test.go`
  (ThemeIsOneFile, ThemeColorComesFromTheTheme, GaugeSegments, ComputerName), `choice_test.go` (against
  `internal/web/testdata/choice.json`), `localsignin_csp_test.go`, `signin_stylesheet_test.go`, and from
  `welcome_test.go`: InstallWords, InstallPace, InstallFailureSaysWhy, ChooseFromPicksTheSmallest,
  MemoryRowsSumToTotal, StripAdvice, PersonKey, NotFoundPage, NoAccessPage, SignedOutPage, SignInFailedPage,
  HomeLeadsToFirstRun. It also checks that every file under `internal/web/static` is embedded byte for byte,
  that every template is embedded as it is, and an asset's answer (type, immutable cache, bytes).
- `test/web/embed.test.ts`: builds `embedcheck.ts` with `bun build --compile`, runs it from another directory,
  and compares the embedded files' digest with the source tree's.
- `test/web/usagepage.test.ts`: all of `usagepage_test.go`.
- `test/web/connect.test.ts`: all of `connect_test.go`.
- `test/web/admin.test.ts`: all of `admin_test.go`.
- `test/web/settings.test.ts`: `settings_test.go` and `updatecheck_test.go`.
- `test/web/chat.test.ts`: `chat_test.go` and `strip_test.go`.
- `test/web/models.test.ts`: all of `models_test.go` but RecipeCompact (in `discover.test.ts`).
- `test/web/lab.test.ts`: all of `lab_test.go` and `labruns_test.go`.
- `test/web/labspeech.test.ts`: all of `labspeech_test.go` and `labtranscript_test.go`.
- `test/web/discover.test.ts`: all of `discover_test.go` and `placement_test.go`, and RecipeCompact.
- `test/web/imports.test.ts`: `backend_choice_test.go`, `backends_host_test.go`, `imports_guard_test.go`,
  `import_copy_test.go`, `import_cancel_test.go` and `shared_audit_lines_golden_test.go` (against Go's
  golden). OnlyTheCommandLineChangesBackends reads the TS sources of web, gateway and library instead of Go's.
- `test/web/pages.test.ts`: `chat_import_test.go`, `studio_boxes_test.go`, `form_restore_test.go`,
  `controls_test.go`, `results_title_test.go`, `picture_edit_test.go`, `preview_site_test.go`,
  `read_failure_test.go`.
- `test/web/search.test.ts`: `search_page_test.go`, `theme_test.go`'s SizeBudgets,
  `settings_permissions_test.go`, `tray_code_test.go`, `asset_imports_test.go`.
- `test/web/review03.test.ts`, `test/web/review03lab.test.ts`: `review03_test.go` (SavingAMissingRoleSaysSo
  is in `admin.test.ts`) and `review03_lab_test.go`.
- `test/web/shell.test.ts`: all of `shell_test.go`.
- `test/web/welcome.test.ts`: the rest of `welcome_test.go` (Forecast, ForecastIgnoresAGuess,
  RoughFigureDoesNotRefuse, SearchRecommendationKeepsARoughNo, WelcomeGetTurnsAnInstalledModelOn,
  StripReadsTheHost, StripWhileSettling, ComputerNameSave, RunningListsEveryRuntime).
- `test/web/chatcandidates.test.ts`: `chat_candidates_golden_test.go`, against Go's golden.
- `test/web/goparity.test.ts`: no Go test file; it pins down what Go's UI gets from net/http and
  encoding/json (MaxBytesReader, ParseForm, ParseMultipartForm and FormFile, ServeMux's cleaned-path
  and trailing-slash redirects and Allow header, json.Unmarshal's partial fill), and the audit actor.
- `test/web/harness.ts`: the Go tests' helpers (`connectUI`, `person`, `withCSRF`, `get`, form posts).

Every Go test file of `internal/web` is ported.

## Deliberate differences

- Template data are view objects with Go's field names (`ID`, `Name`, `CanManage`, ...), built by the
  handlers; a method the templates call is a function-valued property (`Principal.Can`). A missing field
  renders as Go's zero value would; Go would instead fail on a field its struct doesn't have.
- A nil slice or map in a view is `undefined`. `len` of one is 0, as in Go.
- Numbers: Go's int and float64 are both JavaScript numbers. `%v` prints a whole number as an integer.
- `unescapeHTML` (used when the escaper reads attribute values) knows a subset of HTML's named entities.
  None of the templates needs others.
- Gzipped assets have the same content as Go's but different compressed bytes (Bun's zlib, not
  compress/gzip at level 9).
- Request bodies sent to the in-process API keep the order the handler wrote, except where Go marshals a
  map (image and video requests, placement): those keys are sorted as Go's are. The API parses JSON, so
  the order changes nothing it sees.
- Multipart bodies the UI sends to the API (picture edits, transcriptions) are written by
  `multipartBody`, in `multipart.Writer`'s layout with its own random boundary.
- `serveContent` (Go's `http.ServeContent`) serves one byte range, or the whole body for a request that
  asks for several ranges, where Go would answer multipart/byteranges. Players ask for one.
- A speech job is cancelled by completing a `Deferred` that each API call races, not by a context.
- Go's mutexes around the result store, the notes and the jobs aren't needed on one JavaScript thread.
  The one lock kept is each note's collect-once semaphore, since collecting a result yields between
  reading and writing.
- `auditBackendChoice` names the actor as Go does, from the gateway's browser resolver (`Deps.principal`),
  not from the guard's principal: under --no-auth that is a signed-in session if there is one, else
  "environment" with no id, never the synthetic no-auth principal. Outside --no-auth it reuses the
  guard's answer (`r.principal`), which came from the same resolver, rather than asking again.
- `fragment` sets `Cache-Control: no-store`, as Go's does.
- A placement view's `Requested` is `{}` when the API sends none: Go indexes its nil map to nothing,
  and the template port refuses to index an untyped nil.
- SizeBudgets measures with zlib (Bun), whose best compression is about 0.4% larger than Go's
  compress/flate on these files; the test allows 1% for that.
- The handlers are `(u: UI, r: Req, w: Res) => Effect<void>`, Go's handler shape. The UI answers with a
  web `Response` from `makeUI(...).handle(authRequest, tls)`.

## net/http behaviour reproduced in `src/web/http.ts` and `src/web/ui.ts`

- Bodies are read as through `http.MaxBytesReader`: reading stops one byte past the route's limit, so a
  body that is too big is never held whole. A body that can't be read is an error, as in Go (`mutating`
  answers 400, `voiceCreate` says the recording is too large, multipart routes say the form could not
  be read), never an empty body.
- `parseForm` is `ParseForm`: the Content-Type is parsed with `mime.ParseMediaType`, and the body
  (urlencoded only) and the query with `url.ParseQuery`, so a bad escape or a ';' separator in either
  fails the form and `mutating` answers 400 "Bad request".
- `multipartForm` is `ParseMultipartForm`, which runs `ParseForm` first: a malformed query fails it.
  `multipartValue` is `FormValue` after it (the query's value first), and `formFile` is `FormFile`: a
  part with an empty filename is a value, and a file's name is `Part.FileName` (`filepath.Base`).
- The router is Go 1.26's ServeMux: a path that cleaning changes, or that only matches with a trailing
  slash added, is redirected with 307 (Go 1.26's code; earlier Go used 301), the cleaned escaped path
  escaped again as Go does; a 405 carries `Allow` with the path's methods (GET bringing HEAD), sorted.
  `http.Redirect`'s body ends in two newlines (`Fprintln` of a line that ends in one), as Go's does.
- `decodeVoiceList` fills the list as `json.Unmarshal` does: a body that isn't JSON fills nothing, a
  value of the wrong type leaves its own field empty and fails the decode while the rest is still read,
  and the page shows what was read. A whole-number float literal such as `1.0` for an integer field is
  accepted, where Go refuses it: `JSON.parse` does not keep the literal.

## Startup and first run

The Effect gateway parses and caches each page on first use. Static assets and their versions are also
cached on demand. The template tests parse every page, and the compiled embed test checks all assets.

Both builds now send `/app/` through the same first-run and sign-in decisions as `/app`. The chooser
prefers installed models that fit, then the smallest eligible download. A model with a memory warning
is a fallback, and its download confirmation applies only to the selected model.

## Test history

- A reviewer saw one `bun run check` fail one test once ("3496 pass, 4 skip, 1 fail") and pass when it
  was run again, without the test's name. Three full runs after the review fixes (3514 pass, 4 skip)
  did not fail, so the flaky test is not identified and not fixed here.
