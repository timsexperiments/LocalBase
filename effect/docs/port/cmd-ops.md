<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: cmd-ops

The operations commands of `cmd/localbase`: `backup.go`, `imports.go`, `upgrade.go`, `access.go` and `access_*.go`,
`hubcmd.go`, `placement.go`, `connect.go`, `feed.go`, `diagnostics.go`, `loginlink.go`. They are in the command tree
cmd-core built (`src/cmd/app.ts`), in Go's order: `diagnostics`, `connect`, `upgrade`, `backup`, `restore`, `access`,
`backends`, `auth-profiles`, and under `models`: `add`, `search`, `remove-entry`, `import`, `backend`, `inspect`,
`export`, `add-definition`, `delete`, `feed`, `placement`.

## Ported

| Go                         | Effect                   | Notes                                                                                                                                                                                         |
| -------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `access.go`, `access_*.go` | `src/cmd/access.ts`      | `show`, `cloudflare`, `github`, `magic-link`, `email`, `oidc`, `disable`, `policy` (show/apply/starter/test/clear), `bindings adopt`, `users`; the strict policy decode; refusals as Go words |
| `loginlink.go`             | `src/cmd/loginlink.ts`   | `access login-link` (and `--revoke`), `access sessions list/revoke`                                                                                                                           |
| `backup.go`                | `src/cmd/backup.ts`      | `backup`, `restore` (`--undo`, `--bring-back-key`, the port probe, the question), every report section and its caps, the printable copy, the lines after a restore, `--json` in Go's shape    |
| `imports.go`               | `src/cmd/imports.ts`     | `models import/backend/inspect/export/add-definition/delete`, `backends list/show/add/remove`, `auth-profiles list/add/remove`; `openLibrary`, `withLibrary`                                  |
| `hubcmd.go`                | `src/cmd/hubcmd.ts`      | `models search` (reads the token without writing), `models add` (with `--install`), `models remove-entry`                                                                                     |
| `placement.go`             | `src/cmd/placement.ts`   | `models placement` (show, set, `--reset`), the gateway's placement state, `placementLLM`, the fit and placement lines `models show` prints                                                    |
| `feed.go`                  | `src/cmd/feed.ts`        | `models feed status/refresh/use`                                                                                                                                                              |
| `connect.go`               | `src/cmd/connect.ts`     | overview and each client's snippets, `--create-key` (logged as `keys create` logs it), the context from a running gateway or a plan                                                           |
| `diagnostics.go`           | `src/cmd/diagnostics.ts` | the bundle, judged on the command's host, what couldn't be read                                                                                                                               |
| `upgrade.go`               | `src/cmd/upgrade.ts`     | `upgrade` (check, install with `--wait`, managed restart and smoke, rollback), `upgrade rollback`, `upgrade check-updates`; the activity wait with one temporary key                          |
| prompts                    | `src/cmd/prompt.ts`      | `stdinIsTerminal`, `readLine`: an interruptible read of one line, for upgrade's and restore's question                                                                                        |

`src/cmd/models.ts` (cmd-core's) now lists the new `models` subcommands in Go's order and calls `machineFitLine` and
`showPlacementLines` from `placement.ts` directly; the `showExtras` hook it had for this unit is gone.
`connectContext` plans without a gateway itself, as Go's does (it had left that to its caller).

## Go tests ported

- `audit_commands.test.ts`: the access half of `TestAccessCommandsAreAudited`, `TestOtherCommandsAreAudited`'s
  feed, backends, imports, auth-profiles, placement steps and upgrade's temporary key, and
  `TestFeedUseWithARootThatCannotBeOpenedHasNoAuditFields`. `TestEveryCommandIsClassified` now checks every
  command both ways.
- `access.test.ts`: `access_tree` (Go's golden), `access_providers`, `access_email`, `access_users_invite`,
  `invite_email`, `access_policy_normalize`, `access_policy_test_cmd`, `access_unchanged`, `access_policy_issuers`,
  `session_audit`, `dash_args`' three session tests, `root_writes`.
- `connect.test.ts`: `connect_audit`, `connect_context`, `connect_candidates_golden` (Go's golden),
  `connect_gateway_context` (on the lab).
- `diagnostics.test.ts`: `diagnostics_archive`, `diagnostics_refused`, `diagnostics_fit_host`, `diagnostics_golden`
  (Go's golden), `busy_test`'s `TestDiagnosticsReportsWhatItCouldNotRead`, `runs_privacy` (the bundle half).
- `restore.test.ts`, `restore_signin.test.ts`: `restore_report_cli`, `restore_own_settings_cli`, `restore_roles_cli`,
  `restore_keys_cli` (all 13: the three on the real commands, and the ten on the key lines, their caps,
  `bringBackFlag`'s shell-safety rule, `shellQuoted`, `backupArgument` and the lines after a restore),
  `restore_signin_cli`, `restore_lookalike`, and `restore_report_test`'s put-back, catalog, download and letters
  tests (`TestOnlyThoseFieldsKeepTheirLetters`, `TestAFieldThatKeepsItsLettersDoes`).
- `upgrade.test.ts`: `upgrade_test`'s `TestBackendPorts` and `TestManagedStartWaitsForReadiness`, `upgrade_ports`,
  `upgrade_activity`, `upgrade_owner`, `test_seams`' `TestReadyWaitLimit`, `key_sites`'
  `TestUpgradeAsksHowBusyOnlyOfTheGateway`.
- `placement.test.ts`: `placement`, `placement_pending`, `placement_refused`, `placement_reserve`,
  `models_status`' `TestModelsPlacementCLI`, `import_sizes`, `model_id_rule`.
- `hub.test.ts`: `hub_search_read_only`, and (not a Go test) `models search --limit` against what Go's
  `strconv.ParseFloat` switch says for each input, taken from a run of the Go code on darwin/arm64. `models_library.test.ts`: `models_library_golden` (Go's golden).
- `printed_values.test.ts`: this unit's commands in `TestCommandsPrintHostileValuesSafely` (Go's list), and the
  direct writes (the two questions, restore's interruption line) and `new Lines(` (export, backends show, connect's
  snippets, as Go's `keepsLineBreaks`) named. `gateway_proof.test.ts`'s dash walk floor is Go's 15 again.

## Go tests not ported, and why

- `restore_report_test.go`'s reflection tests (`TestEveryStringInTheReportIsMadePrintable`,
  `TestMakingTheReportPrintableLeavesItAlone`, `TestTheReportPrintsNothingThatActsOnATerminal`,
  `TestTheReportPrintsWhatItHolds`): they walk the report by reflection to plant a value in every string. The
  printable copy here is written per type (see below), so the compiler makes a new field show; the letters rule is
  tested by `TestOnlyThoseFieldsKeepTheirLetters`.
- `upgrade_test.go`'s `TestReleaseBuildSetsNoTestKey` and `TestTestKeyFilesAreTagged`: they read Go's build
  scripts and build tags. The test key is the upgrade unit's (`src/upgrade/testkey.ts`, a `--define`).
- `runs_privacy_test.go`'s half that reads the repository's shell tools: not this build's.

## Deliberate differences

- The printable copy of a restore report is a function per type, not Go's reflection walk: the fields Go tags
  `report:"letters"` (a key's name, a role, the target, the cautions) keep their letters, every other string goes
  through `printableASCII`.
- `--json` restore reports are built from the TS report: Go's `omitempty` fields are left out when empty, and lists
  Go would write as `null` (a nil slice) are `[]`. `models add --json`'s `detectedCapabilities` is `[]` when
  nothing was detected, as Go's (`GenerateEntry` starts it as `[]string{}`).
- An interrupt during backup, restore's staging or its question is the fiber's interruption: the line Go returns
  as the error ("Interrupted. Nothing was ...") is written to stderr, and the run ends as an interrupted command does.
- Once restore's question is answered, the commit, its audit record and the lines after it run uninterruptibly:
  Go traps SIGINT/SIGTERM for the whole run and never hands that context to `Commit`, so a signal there does not stop
  the restore. Here an interrupt would otherwise leave a half-applied root with its journal, since `commitStaged`
  rolls back only on a failure.
- `models import` keeps Go's one deadline across prepare, fetch and publish. Only a fetch the deadline stops says the
  import took too long; prepare or publish that run past it waiting for the root fail with Go's
  `context deadline exceeded`, and a publish that has the root finishes and is reported (its `done` callback hears of
  it even when the deadline passes meanwhile), with its audit records and selection, as Go's does.
- `models search --limit` reads its value as `strconv.ParseFloat` does (`parseFloatGo` in `hubcmd.ts`): `inf`,
  `infinity` and `nan` in any case, digits split by single underscores, hex floats with a `p` exponent; a finite
  value too large for a float64 is a syntax error. Go's `n != float64(int(n))` is taken as it runs on arm64, where
  `int` saturates: NaN, ±Inf and anything past ±2^63 say "expected int". The review that asked for this said `INF`
  gives "Too big" and `0x10` is accepted with limit 16; run on Go, `INF` says "expected int" and `0x10` is a syntax
  error (a hex float needs its `p`), so the port follows the run, not the review.
- The questions read stdin through `readLine` (an interruptible callback) where Go reads in a goroutine.
- Go's `env.readyWait` is the `ReadyWait` Context reference; `readyWaitLimit` reads it.
- `upgradeBinaryPath` is the real path of `process.execPath`: under `bun src/main.ts` that is Bun, so only a built
  binary upgrades itself.
- `placementLLM` builds its own request from the stored placement, keeping unset layers unset where `hostPlacement`
  would make them 0, and runs with Effect's log level at None so the runtime's logs don't reach the terminal.
- The diagnostics golden is compared with the catalog's JSON syntax error in Go's words: the catalog unit's parser
  words it as JavaScriptCore does.

## Left undone

Nothing of the commands. The Go tests above that aren't ported are the only gaps.
