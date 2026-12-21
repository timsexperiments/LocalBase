<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: admin

`internal/gateway/admin/keys` and `internal/gateway/admin/records`: the gateway's key, access, Hugging Face
token, host, computer name, admission preview, usage, update and voice routes. Each is a handler that reads the
`HttpServerRequest` and answers an `HttpServerResponse`; none fails. Wiring them into the gateway's route table is
the gateway's.

## Ported

| Go                       | Effect                                               | Shape                                                                                                                                                                                                                                          |
| ------------------------ | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (shared answers)         | `src/gateway/admin/respond.ts`                       | `goMap` (a Go map's sorted keys), `jsonMap`, `fail`, `error`, `bare`                                                                                                                                                                           |
| `keys/keys.go`           | `src/gateway/admin/keys/keys.ts`                     | `Handler` (`apiKeys`, `accessManagement`, `hfToken`), `Options`, `LLMConfig`, `domainError`, `prepareAccessChange`; the admin write lock (`adminMu`) and its test hook `beforeAdminWrite`; the caller re-read (a revoked key or person is 401) |
| `keys/keys.go` (decode)  | `src/gateway/admin/keys/request.ts`                  | `parseAccessRequest`: Go's strict `accessRequest` decode, each action's checks, the policy normalisation and its lockout refusal                                                                                                               |
| `keys/keys.go` (HF)      | `src/gateway/admin/keys/hf.ts`                       | `hfToken`, `checkHFToken`, `hfEndpoint` (`HF_ENDPOINT`)                                                                                                                                                                                        |
| `records/host.go`        | `src/gateway/admin/records/host.ts`                  | `hostAPI` (memory split, activity), `computerNameAPI`, `admissionAPI`, `computerName`, `COMPUTER_NAME_KEY`                                                                                                                                     |
| `records/usage.go`       | `src/gateway/admin/records/usage.ts`                 | `usageAPI`, `changeActor` (instance token or permission)                                                                                                                                                                                       |
| `records/update.go`      | `src/gateway/admin/records/update.ts`                | `updateAPI`, `stateValue`                                                                                                                                                                                                                      |
| `records/voices.go`      | `src/gateway/admin/records/voices.ts`                | `voicesAPI`, `VOICE_MULTIPART_OVERHEAD`                                                                                                                                                                                                        |
| `records/*.go` (Options) | `src/gateway/admin/records/options.ts`, `records.ts` | `Handler`, `Options`, and the slices of the runtimes it reads (`LLMRuntime`, `ServiceRuntime`, `RuntimeSet`); the real `LLM` and `Service` satisfy them (checked in the test)                                                                  |

One runtime change: `Service.previewAdmission` (`src/runtime/service.ts`) now answers a missing install that does not
preflight from the catalog with an empty preview, the demand it estimated and `missing`, instead of failing, as Go's
`Service.PreviewAdmission` returns the demand with that error. The admission preview's `demandSource` then shows the
estimate's confidence, as Go's does.

Two auth functions became exported for the access decode: `decodeRegistration` (`src/auth/access.ts`) and
`decodeEmail` (`src/auth/email.ts`, which `parseEmail` now calls). Their behaviour is unchanged.

## Go tests

- `keys/race_test.go`: both tests, in `test/gateway/admin/keys/race.test.ts` (`harness_test.go` became
  `harness.ts`). Removing the lock fails both.
- `internal/gateway` tests that exercise these routes, at the handler level:
  `key_authority_test.go`, `access_ops_golden_test.go` (the request shapes and answers), `lockout_test.go`,
  `policy_lockout_test.go`, `email_unreadable_test.go` → `authority.test.ts`; `hf_token_publish_test.go` and the
  route's answers → `hf.test.ts`; `host_test.go` (memory split, clamp, unknowns, settling, activity, computer name,
  admission preview), `usage_test.go` (scopes, who can clear, changes, 413, instance token), `update_test.go`
  (the route, its permissions and validation) and the voice routes → `test/gateway/admin/records/records.test.ts`.
  About 56 tests in all.

Not ported here, and why:

- The audit lines (`audit.access-changed`, `audit.access-refused`, `audit_routes_test.go`,
  `audit_unchanged_test.go`) come from the gateway's audit middleware; the handlers set the unchanged note it reads.
- The `/app/api` real browser session tests, `noauth_routes_test.go`, `route_matrix_test.go`, `openapi_test.go`,
  `ui_oracle_test.go`, `telemetry_routes_test.go`, `credential_lookup_test.go`, `model_permissions_test.go`,
  `form_limits_test.go`, `infer_wiring_test.go` and `admission_boundary_test.go` need the whole gateway (routing,
  the auth middleware, the instance token's loopback rule, real runtimes); they belong to the gateway unit.
- `TestAdmissionPreviewAssumeInstalled`'s figures need a real chat model; its handler part (only
  `?assumeInstalled=1` reaches the runtime as `true`) is tested with fake runtimes.
- The host tests that load a real chat model, and detached runs' counts beyond a fake `activeRuns`.
- `internal/gateway/admin/models` is a separate unit.

## Deliberate differences

- An unknown `AccessError` code answers 400; Go would panic in `domainError`.
- An LLM model's admission preview with no LLM runtime answers 501 (`notConfigured`); Go would dereference nil.
- Not a difference: an LLM model that is not downloaded answers `demandSource: ""`. Go's `LLM.switchDemand`
  returns its zero `Demand` with `errNotInstalled` before estimating anything, so Go's answer is `""` too.
- The first look at the body for its `action` (which picks the permission the request needs) matches the field name by simple lowercasing, not Go's Unicode case folding.
- Numbers in bodies are read by `JSON.parse`, so integers beyond 2^53 lose precision where Go would refuse or
  keep them; every field here is bounded well below that.

## Left

- Wiring the handlers into the gateway's route table, with the audit middleware and the real `localCLI` check.
