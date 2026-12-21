<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: cmd-core

The core of `cmd/localbase`: `main.go`, `version.go`, `serve.go`, `config.go`, `configure.go`, `env.go`, `keys.go`,
`service.go`, `logs.go`, `doctor.go`, `busy.go`, `usage.go`, `voices.go`, `speech.go`, `models.go`, `smoke.go`,
`audit.go`, `maintenance.go`. The program is `local-base` (`package.json` `bin`, `bun run build` writes
`dist/local-base`), built on the ported `internal/cli` (`src/cli`). `src/main.ts` starts the lab debug listener when
asked (outside release builds) and runs `app()`.

## Ported

| Go                                             | Effect                           | Notes                                                                                                                                                                                                                                      |
| ---------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `main.go` (`main`, `app`)                      | `src/main.ts`, `src/cmd/app.ts`  | Go's command order, root summary, default command `configure`, `explainError`, `--version` / `--json --version` details. Exit codes as Go: the App's code, 0 after a serve or `logs --follow` stopped by a signal                          |
| `audit.go` (`sayIfInstalled`, `userAction`)    | `src/cmd/common.ts`              | with `withEnv` (openEnv plus `audit.WithResult`), `intOpt`, `inputError`, `shownPath`, `KINDS`                                                                                                                                             |
| `env.go`                                       | `src/cmd/env.ts`                 | `openEnv` (root init, store, catalog, settings or a first default configuration saved, the root check, former selections kept, model validation), `save`/`saveAs`, `hostFor`, `memoryGB`, `checkOtelEnvironment`                           |
| `env.go` (`readEnv`, `readEnvKeepingProblems`) | `src/cmd/readenv.ts`             | apart from `env.ts` so serve's modules don't import the backup code (`unfinishedWrite`)                                                                                                                                                    |
| `busy.go`                                      | `src/cmd/busy.ts`                | `explainError`, `failedRead`, `unreadableSettings`, `persistedConfig`                                                                                                                                                                      |
| `version.go`                                   | `src/cmd/version.ts`             | `version`, and the build JSON in Go's field order                                                                                                                                                                                          |
| `serve.go`                                     | `src/cmd/serve.ts`               | every flag, its help and range check before the root is opened, `--log-level` names and offsets, the reporter; the run is `gatewayrun.run` with openEnv as its opener                                                                      |
| `config.go`                                    | `src/cmd/config.ts`              | `config validate`, `plan` (with `--detailed-exit-code`), `apply` (restart decision, activation), `show`; `readConfigIfPresent`, `activationFailed`                                                                                         |
| `configure.go`                                 | `src/cmd/configure.ts`           | all options, `--config` TOML overrides, the merge (`conf.mergeInput`), settings in one transaction with the configuration, toggle audit lines, the first key                                                                               |
| `keys.go`                                      | `src/cmd/keys.ts`                | `init`, `keys list/create/revoke/rotate/scopes`                                                                                                                                                                                            |
| `service.go`                                   | `src/cmd/service.ts`             | `start`, `stop`, `restart`, `status`, log outage reports                                                                                                                                                                                   |
| `logs.go`                                      | `src/cmd/logs.ts`                | snapshot and `--follow`                                                                                                                                                                                                                    |
| `doctor.go`                                    | `src/cmd/doctor.ts`              | every line and data key, unreadable database exit 1, left read copies, sign-in bindings, GPU lines                                                                                                                                         |
| `models.go`                                    | `src/cmd/models.ts`              | `models catalog/recommend/list/install/show/forget-peaks/cancel`                                                                                                                                                                           |
| `voices.go`, `speech.go`                       | `src/cmd/voices.ts`, `speech.ts` | as Go                                                                                                                                                                                                                                      |
| `usage.go`                                     | `src/cmd/usage.ts`               | the report, its table, `usage clear/retention/recording` through the gateway when one runs                                                                                                                                                 |
| `smoke.go`                                     | `src/cmd/smoke.ts`               | the steps, the temporary key and its removal                                                                                                                                                                                               |
| `maintenance.go`                               | `src/cmd/maintenance.ts`         | `reset`, `uninstall` (with `backupsLeftBehind` from `backup.go`)                                                                                                                                                                           |
| `lab_debug.go`                                 | `src/cmd/labdebug.ts`            | `/debug/stats` (Go's keys; goroutines, threads and numGC are 0, heap figures are JSC's) and `/debug/free`; no pprof. Started by `main.ts` when `LOCALBASE_LAB_DEBUG_ADDR` is set, outside release builds; it never keeps a command running |
| helpers from other units' files                | `src/cmd/shared.ts`              | `loginlink.go` (`printLoginLink`, `firstRunLoginLink`, `gatewayListen`) and `access.go` (`noManagerWarning`), used by this unit's commands; the units that own those files use them from here                                              |

Every leaf's `--help` was compared with the Go binary's: identical, apart from the command lists, which lack the
other units' commands (see below).

## Changes to other units' code

- `src/gatewayrun/run.ts`: `ServeOptions.open`, Go's `Opener`: an Effect run before the gateway layer is built
  (`OpenFailed` carries its failure). serve passes openEnv, so a root with no database gets its first configuration
  as Go's serve does.
- `src/conf/GatewayConfig.ts`: the `--no-auth requires a loopback --host` refusal is gone from `resolveSettings`;
  serve refuses in Go's words through the run's no-auth host check. Its test now expects success.
- `src/obs/json.ts`: `rawJSON`, a value `marshalGo` writes as given (logs prints the gateway's records as read).
- `test/fixture.ts`: a fixture root is now made as Go makes one (canonical path and its marker): the real CLI refuses
  a nonempty directory without a marker, as Go's `root.Init` does.
- `package.json`, `README.md`, `bench/compare.ts`: the binary is `local-base`.
- `src/version/version.ts`: `Version` takes `--define LOCALBASE_BUILD_VERSION='"…"'`, as Go's `-X …version.Version`
  (scripts/build.sh stamps it), so a build can be stamped with every field Go's can.
- `src/obs/sink.ts`: `Sink.openSync` reports a logs path that exists and isn't a directory as `ENOTDIR`, as Go's
  `MkdirAll` does (Node says `EEXIST`). The audit warning then says `not-a-file`, as Go's does, not `write-failed`.
- `src/cmd/models.ts` (this unit): `models cancel` posts `{"action":"cancel","modelId":…}`, Go's sorted map order.

## Go tests ported (`test/cmd/`)

- `serve.test.ts`: `serve_flags_test.go` (both), `run_limits_flags_test.go`, `serve_report_test.go`,
  `noauth_test.go` (all four), `env_overrides_test.go`, `serve_reach_test.go` (Go walks the functions serve reaches;
  here the command modules `serve.ts` imports, transitively, and their imports of `src/backup/`).
- `commands.test.ts`: `keys_scopes_test.go`, `doctor_status_test.go`, `config_test.go`, `config_unreadable_test.go`,
  `activation_failed_test.go`, `models_status_test.go` (show status, defaults leave active, NVIDIA lines),
  `test_seams_test.go` (`TestHostForTakesTheContextsHost`).
- `configure.test.ts`: `configure_refused_test.go`, `configure_tx_test.go`, `configure_toggles_audit_test.go` (both
  toggles), `usage_test.go` (all three), `version_test.go` (unstamped; see below).
- `configure_merge.test.ts`: `configure_merge_test.go`, all of it (the coverage check reads `mergeInput`'s source
  for `cfg.X =` where Go reads `MergeInput`'s AST).
- `busy.test.ts`: `busy_test.go`, all but `TestDiagnosticsReportsWhatItCouldNotRead` (diagnostics unit). A database
  held busy from another process is Go's own helper (`busyread.ts` builds `internal/diagnostics`'s test binary into
  `.scratch/bin` and runs its `TestRecoveringHelper`, as Go's tests do: it takes fcntl byte-range locks on the -shm,
  which Bun can't). `TestNoStoreReadThrowsAwayItsError` reads `src/cmd` for a store call whose failure is ignored or
  turned into a value (`Effect.ignore`, `option`, `orElseSucceed`, `catch*`, `orElse`).
- `audit.test.ts`: `audit_rest_test.go`'s `TestAnOddTargetIsNotLogged`,
  `TestAServiceCommandOnTheDefaultRootIsRefusedInATest`, `TestScratchRootsGetNoInstalledNotice`,
  `TestReadEnvHasTheRootsAuditLog`.
- `models.test.ts`: `forget_peaks_test.go`, `video_refusal_test.go`, `read_copies_test.go` (all three; the live
  reader's lock is the store's own `flock` through `tryLock`, per open file, so it holds against the command in the
  same process).
- `version.test.ts`: `version_test.go`, all three: the program built as `bun run build` does, stamped with
  `--define` (`TestVersionStamping`), built twice to the same bytes (`TestBuildIsReproducible`; both outputs share a
  file name, since macOS's ad-hoc signature carries it), and with and without `LOCALBASE_TEST_KEY`
  (`TestOnlyATestKeyBuildSaysSoInVersion`).
- `activate.test.ts`: `activate_test.go`, all five.
- `lab_gateway.test.ts`: `shutdown_order_test.go`, `runtime_port_test.go`. `lab.ts` is the part of Go's
  `test/lab` they use: a scratch root with a model of every modality, the Go fake backend under each runtime's name,
  lab backend definitions, a fake host file, and `bun src/main.ts serve` with a scrubbed environment and free ports.
- `gateway_proof.test.ts`: `owner_proof_test.go`, `instance_reads_test.go`, `instance_writes_test.go`,
  `key_sites_test.go`'s smoke test (their `gatewayPlacement` and `gatewayActivity` parts are the placement and
  upgrade units'), `dash_args_test.go`'s `TestEveryPositionalTakesADashValueAfterTheSeparator` (the walk's floor is
  10 here, Go's 15 with every unit's commands).
- `printed_values_test.go` → `printed_values.test.ts`: the three command tests with this unit's commands (Go's
  "not utf-8" value has no JS string), and the two source checks: direct writes and `new Lines(` counted per file
  against a named list in `src/cmd`, `src/cli`, `src/audit`, and every `new TextError(` in `src` named. Formats
  are literal by type (`c.info` takes a template).
- `audit_commands.test.ts`: `audit_test.go`'s `TestEveryCommandIsClassified` (Go's whole table; lines for other
  units' commands are skipped until they exist), the keys half of `TestAccessCommandsAreAudited`,
  `TestAnAuditRecordThatCannotBeWrittenIsMentioned` (keys create and config apply), and `audit_rest_test.go`'s
  `TestOtherCommandsAreAudited` for configure, speech marking, usage, voices add/remove, models forget-peaks, config
  apply, reset and configure's first key.
- `labdebug.test.ts`: the listener (Go has no test of `lab_debug.go`), and its loopback-only refusal.
- `details.test.ts`: what Go gets from its standard library and this unit copies by hand: `%g` (smoke's timeout),
  `strconv.Atoi`'s range (`usage retention`), errorReason's 300-byte cut, `logs --json` compacting a stored line
  (`json.RawMessage`), and a refused stdout write ending `logs --follow --json`.
- `labseam.test.ts`: `labseam_test.go`, adapted to a seam switched off at run time. Go's
  `TestLabSeamFilesAreTagged` becomes: each lab setting's name is written once, as its `*_ENV` constant, and every
  line that reads one from the environment asks `releaseBuild()` (the search is checked against planted mistakes and
  against the four files that read them). `TestDefaultBuildHasNoLabSeam` becomes: a development build honours
  `LOCALBASE_LAB_DEBUG_ADDR` and `LOCALBASE_LAB_HOST_FILE`, and a build stamped as a release ignores both.
- `actor_kinds.test.ts`: `audit_test.go`'s `TestActorKindsAreOneVocabulary`, reading `src/cmd`, `src/gateway`,
  `src/auth` and `src/audit`: the value after `actor_kind`, a literal given to `actor`/`actorKind`, and the `kind`
  of an object literal with `permissions` (a Principal) or of exactly `kind` and `id` (an actor). One exception:
  `"host"` in `src/auth/auth.ts`'s chat-slice `Auth` service, which nothing provides any more (the auth unit owns it).

`harness.ts` is Go's `runApp` and `roomyHost`: the App in process, writing to buffers, with an optional fixed host in
its Context. Each file moves HOME and `LOCALBASE_ROOT` into its own scratch directory; every run gets a
`ConfigProvider` read from the environment then, as Go's tests read `t.Setenv` values (Effect's default provider
reads the environment once per process).

## Go tests not ported, and why

- `busy_test.go` `TestDiagnosticsReportsWhatItCouldNotRead`: diagnostics is another unit.
- `test_seams_test.go` `TestReadyWaitLimit`: `env.readyWait` and `readyWaitLimit` are upgrade's seam
  (`readyWaitLimit` is in `upgrade.go`); the upgrade unit ports it with that command.
- `labseam_test.go` as written: Go keeps the lab seam out of a default binary with a build tag, so the binary has no
  trace of it. The Effect build's seams are switched off in a release build (a stamped commit) at run time, as the
  memory and gatewayrun units chose, so their names are in every binary; `labseam.test.ts` tests that instead.
- The other units' parts of the cross-cutting tests: the access steps of `TestAccessCommandsAreAudited` and
  `TestAnAuditRecordThatCannotBeWrittenIsMentioned`; the backends, auth-profiles, models import/backend/delete/
  add-definition/feed/placement and upgrade steps of `TestOtherCommandsAreAudited`;
  `TestFeedUseWithARootThatCannotBeOpenedHasNoAuditFields` (models feed); `models_status_test.go`
  `TestModelsPlacementCLI`; `gatewayPlacement` in the instance and owner tests; `key_sites_test.go`
  `TestUpgradeAsksHowBusyOnlyOfTheGateway`; `dash_args_test.go`'s session tests (access); the other units' commands in
  `TestCommandsPrintHostileValuesSafely`.
- The other units' tests (`access_*`, `backup`/`restore_*`, `connect_*`, `diagnostics_*`, `upgrade_*`,
  `placement_*`, `hub_*`, `import_*`, `invite_*`, `session_audit`, `model_id_rule`, `root_writes`, `runs_privacy`).

## Deliberate differences

- `hostFor`: a test's host is a `Context.Reference` (`TestHost`) where Go puts it in the App's `context.Context`.
  Outside release builds, `LOCALBASE_LAB_HOST_FILE` is honoured as the lab build's host. `reset` sizes its new
  configuration with `machineHost` (Go's `memory.NewHostProvider`), so a test's host never applies there, as in Go.
  The lab host file does apply to reset in a development build: Go's lab build puts the lab host inside
  `memory.NewHostProvider` itself, so its reset reads the fake host too, and a development build here is the lab
  build's counterpart.
- The lab debug listener (`lab_debug.go`): Go compiles it only with the `localbase_lab` tag; here it runs outside
  release builds when `LOCALBASE_LAB_DEBUG_ADDR` is set. That is more builds than Go's (any unstamped one, `bun
  src/main.ts` and a `bun run build` without `--define` included), so it listens only on a loopback address: Go's
  `:port` (every interface) or any other host is refused with a line on stderr and the command carries on. The lab
  itself uses `127.0.0.1:<port>`. It serves `/debug/stats` and `/debug/free` but no pprof, and
  Go-only figures (goroutines, threads, GC count) are 0.
- The exit code after a signal: Go's serve and `logs --follow` return 0 when stopped as asked. Here the command marks
  that it stopped cleanly (`signals.ts`) and `main.ts` exits 0 on an interrupt that followed it.
- `printUsage` writes the table in one write and turns a throw into the error; `Ctx.info` lines that fail are not
  caught (Go's `fmt.Fprintf` ignores them). The test fails the table's write only.
- The lab tests' gateway runs `bun src/main.ts`, not a built binary, so they test the source a build is made from.
- `models show` has a `showExtras` hook for the placement unit's lines (Go's `machineFitLine`, placement block).
- Expected failures that are only words (Go's `errors.New`/`fmt.Errorf` in a command) are `CommandError`, and a
  failed filesystem call is `FsError` (`src/cmd/errors.ts`); both print the same message as before.

## Left

- Text-mode `models show` for an LLM prints no machine-fit line (Go's `machineFitLine`, which replaces the
  `  This machine:` line) and no CPU/GPU placement block (`showPlacementLines`) until the placement unit, which
  owns `placement.go`, fills `showExtras`. The JSON output is complete.

- The other command units' commands, marked where Go puts them in `src/cmd/app.ts`: `diagnostics`, `connect`,
  `upgrade`, `backup`, `restore`, `access`, `backends`, `auth-profiles`, and `models add/search/remove-entry/import/
backend/inspect/export/add-definition/delete/feed/placement`.
