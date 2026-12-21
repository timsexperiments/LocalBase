<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: conf

Configuration rules that need the catalog (`internal/conf`), and the settings `serve` resolves
(`src/config/GatewayConfig.ts`, moved here).

## Ported

| Go               | Effect                    | Shape                                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `conf.go`        | `src/conf/conf.ts`        | `DEFAULT_*` ports and sizes, `canBeDefaultLlm`, `activateFirstInstall`, `defaultConfig` (Go's `Default`), `videoTarget`, `ineligible`, `EXPERIMENTAL_OPT_IN`, `kindField`, `Issue`/`issueString`/`summary`, `validateModels`, `validateRow`, `InvalidError`, `check`, `publicConfig` (Go's `Public`), `keepFormerSelections` (an Effect), `DocumentError` |
| `declarative.go` | `src/conf/declarative.ts` | `parseDocument`, `document`, `project`, `compose`, `Change`, `Plan`, `planChanges`, `render`; the zod-shaped validator issue for issue                                                                                                                                                                                                                    |
| `input.go`       | `src/conf/input.ts`       | `Input`, `mergeInput` (returns `{ warnings, error? }`), `notBuiltIn`, `toggleChanged`                                                                                                                                                                                                                                                                     |
| `overrides.go`   | `src/conf/overrides.ts`   | `Overrides`, `emptyOverrides`, `parseOverrides`                                                                                                                                                                                                                                                                                                           |
| `env.go`         | `src/conf/env.ts`         | `applyEnvFrom(cfg, getenv)` (pure) and `applyEnv(cfg)`, which reads the variables through `Config`                                                                                                                                                                                                                                                        |
| `restart.go`     | `src/conf/restart.ts`     | `restartDecision` → `Result<boolean, DocumentError>`                                                                                                                                                                                                                                                                                                      |
| `active.go`      | `src/conf/active.ts`      | `RunningConfig`, `recordActive(rootDir, sql, running, kind, modelId)` under the root's operation lease                                                                                                                                                                                                                                                    |

`src/conf/GatewayConfig.ts` (from `src/config/`) now opens the database with `Store.layer` (migrated, WAL, writable,
held, as Go's store opens it) instead of its own `query_only` connection, reads the row with `Store.loadConfig`
(Go's scan rules and messages), and applies `LOCALBASE_HOST`, `LOCALBASE_PORT` and `LOCALBASE_CTX_SIZE` with
`applyEnv`, as Go's `gatewayrun.Run` does, so a bad value is bad input with Go's message. Flags still win. The
layer still provides `SqlClient`, and now `Store.Service` too. Every importer was updated; `src/config/` is gone.

## Go tests ported

- `declarative_test.go` (`TestDeclarativeGolden`): every case of `internal/conf/testdata/declarative.json`, read
  from the repository — parse errors, normalized documents, the three plans and the rendering, plus the base
  round trip. → `test/conf/declarative.test.ts`
- `defaults_test.go` (both tests), and `document_fuzz_test.go`'s seeds (each must fail cleanly; the fuzzer itself is
  Go's). → `test/conf/declarative.test.ts`
- `configure_rules_test.go`, `restart_test.go`, `env_test.go` (both), `first_install_test.go`, `former_test.go`.
  → `test/conf/rules.test.ts`

Added (Go covers these through `cmd/localbase`'s configure and gateway tests, which belong to other units):
`test/conf/input.test.ts` (`parseOverrides`, `mergeInput`, the row rules, `check`'s message, `publicConfig`),
`test/conf/active.test.ts` (`recordActive`), `test/conf/GatewayConfig.test.ts` (replaces `test/database.test.ts`:
the store opens a Go-made WAL root writable, a missing database is refused, an empty active LLM and a row whose
models fail the catalog are refused, row → environment → flags precedence,
a bad `LOCALBASE_*` value, `--no-auth`).

## Deliberate differences

- **Errors** are values: `DocumentError` and `InvalidError` are `Data.TaggedError`s with Go's messages. Functions
  that return `error` in Go return a `Result` (`parseDocument`, `parseOverrides`, `planChanges`,
  `restartDecision`), `undefined | error` (`check`, `applyEnvFrom`), or fail an Effect (`applyEnv`,
  `recordActive`).
- **`mergeInput`** mutates `cfg` as Go does and returns `{ warnings, error? }` for Go's `(warnings, err)`.
- **Go map iteration.** `validateRow` reports `memory.systemReserve` before `memory.acceleratorReserve`, and
  `parseOverrides` reads a reserve's keys sorted; Go ranges over maps there, so its order varies run to run.
- **nil vs empty.** `project`/`compose` give every kind a list (`[]`) where Go may keep a nil slice;
  `publicConfig` writes `null` for a kind the config has no list for, as Go's `json.Marshal` of nil does.
- **`publicConfig`** builds its keys in sorted order so `JSON.stringify` matches Go's marshalled map.
- **`serve` and a root without a database.** Go's `serve` (via `openEnv`) creates the root and writes a default
  configuration. The Effect `serve` still refuses a root without a database ("run `local-base configure` first");
  that is `cmd/localbase/env.go`, the cmd unit's. For a root that has a row, `resolveSettings` does what `openEnv`
  does until cmd is ported: loads the root's catalog, refuses a row from another root, runs `keepFormerSelections`,
  and refuses a row that fails `validateModels(cfg, cat, false)` with Go's `InvalidError`. An empty
  `active_llm_model` was never accepted: `Store.loadConfig` refuses it with Go's `store.LoadConfig` message
  ("config active_llm_model is empty"), which is also what Go's `serve` reports, since `LoadConfig` fails before
  `ValidateModels` runs.
- `GatewayConfig`'s own flag checks (port ranges, `--no-auth` with a non-loopback host) now fail with
  `DocumentError` (bad input) instead of the former local `NotConfiguredError`; `NotConfiguredError` is the store's.

## Left undone

- Nothing in `internal/conf`. Callers in other units: `configure`/`config validate|plan|apply|show`, `doctor`,
  `keys`, `maintenance` (cmd), `backup` restore validation, and the gateway's `RecordActive` on a model switch
  (gateway/gatewayrun) should use these modules when ported. `serve`'s first-run default configuration (above) belongs to cmd.
