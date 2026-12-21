<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: auth

API keys and scopes, browser sign-in (Cloudflare Access, OpenID Connect, magic links), sessions, the
access policy, managed users, the lockout guard, one-time local sign-in, and the browser access and email
delivery files (`internal/auth`). Everything is in `src/auth/`.

## Ported

| Go                                                                                           | Effect                                                        | Shape                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth.go`                                                                                    | `auth.ts` (was `Auth.ts`)                                     | `PERMISSIONS`, `DEFAULT_KEY_SCOPES`, `Principal`, `can`, `ownerId`, `canonical`, `token`, `isBrowser`, `Resolver`, and the `Auth` service the gateway already used               |
| `keys.go`                                                                                    | `keys.ts`                                                     | `publicKey`, `validScopes`                                                                                                                                                       |
| `policy.go`                                                                                  | `policy.ts`                                                   | `Policy`, `Role`, `Binding`, `normalizePolicy`, `clonePolicy`, `starterPolicy`, `validEmail`, `revision`, `AccessError`                                                          |
| `policystore.go`, `decision.go`                                                              | `policyStore.ts`, `decision.ts`                               | `loadPolicy`, `applyPolicy`, `clearPolicy`; `Identity`, `Decision`, `evaluatePolicy`, `resolvePolicy`                                                                            |
| `issuers.go`                                                                                 | `issuers.ts`                                                  | `issuersOf`, `magicIssuer`, `openSignIn`, `bindIssuers`, `inviteIssuer`, `countUnbound`, `unboundNotice`, `adoptBindingIssuers`, `adoptBindingIssuer`                            |
| `users.go`                                                                                   | `users.ts`                                                    | managed users (invite, roles, status, remove, list), browser sessions, magic-link tokens, `signedIn`                                                                             |
| `guard.go`, `authority.go`                                                                   | `guard.ts`, `authority.ts`                                    | `Guard`, `loadGuard`, the lockout errors; `KeyCaller` and the grant checks                                                                                                       |
| `access.go`, `access_plans.go`                                                               | `access.ts`, `accessPlans.ts`                                 | `ui-access.json` (read, validate, save, summary) and the plans the CLI and admin API share                                                                                       |
| `email.go`, `email_plans.go`, `user_plans.go`, `policy_plans.go`                             | `email.ts`, `emailPlans.ts`, `userPlans.ts`, `policyPlans.ts` | `email-delivery.json`, `sendEmail` (SMTP over `node:net`/`node:tls`, no dependency), the test email, invitations, `preparePolicy`, `testPolicy`                                  |
| `jwt.go`                                                                                     | `jwt.ts`                                                      | `JWKS` (one fetch at a time, 30 s wait after a failure, 5 s fetch limit) and `verify` for RS/PS/ES/EdDSA via `node:crypto`                                                       |
| `browser.go`, `login.go`, `loginstate.go`, `oidc.go`, `magic.go`, `cloudflare.go`, `csrf.go` | `browser.ts`                                                  | `Browser`: authenticate/authorize, logout, start/complete login, establish, magic links (4 background workers), Cloudflare Access, `sameOrigin`, `sameOriginStream`, login state |
| `pages.go`, the shared helpers                                                               | `respond.ts`, `web.ts`                                        | pages, CSP, `deny`, `redirect`, cookies, form reading; `AuthRequest`, Go's query and cookie rules                                                                                |
| `local.go`, `loopback.go`, `start.go`, `lookup.go`                                           | `local.ts`, `loopback.ts`, `start.ts`, `lookup.ts`            | local links and sessions, the loopback rules, `nameBindingIssuers`, `firstRunLink`, `localLinkURL`, `LookupState`                                                                |

Log events keep Go's names (`auth.signin`, `auth.signin-failed`, `auth.magic-link-dropped`, …) as an `event`
annotation. Every transaction goes through `transaction(sql, "auth.…", …)`.

## Go tests

All 34 test files are ported to `test/auth/*.test.ts` (191 Bun tests, many of them table-driven over the Go cases), with these changes:

- The fake identity provider is in-process: the `Browser` takes a `fetch`, and the tests pass one that answers
  for the provider, instead of an `httptest.NewTLSServer`. Cloudflare's key URL is routed the same way.
- Go's goroutine-count bound in `TestAFloodOfMagicLinkRequestsStartsLittle` is checked as the number of
  magic-link workers running (at most 4). Tests that fill the worker slots by hand fill them with real work held
  on a gate.
- `TestNewBrowserSetsUpWhatSignInNeeds` checks what is visible from outside (the HTTP client's timeout and
  redirect rule are in the default `fetch`, not a field).
- `jwt_fuzz_test.go`: the seeds, plus 500 mutations of them, run as an ordinary test. There is no fuzzer.

Added beyond Go's tests, where Go's standard library does the work and JS differs:

- `email.test.ts`: `sendEmail` over STARTTLS to a fake SMTP server on 127.0.0.1, addressed by IP (the
  certificate's IP SAN is checked, as `tls.Config{ServerName}` does), and a server that stalls after STARTTLS,
  which must end as `DeliveryError(timeout)` and not an unhandled error. It runs in a child process that trusts
  a certificate made with `openssl` (skipped where there is none); the deadline is shortened through
  `smtpTiming`.
- `goparity.test.ts`: domain literals in `validEmail` (`net.ParseIP`), `strings.ToLower` and
  `strings.EqualFold` on non-ASCII text, and `json.Decoder.Decode` (first value, trailing bytes ignored) for
  the JWKS body, `ui-access.json` and `email-delivery.json`.

## Deliberate differences

- Handlers take an `AuthRequest` (method, target, host, headers, peer and listener address, body) and return a
  web `Response`, inside `Effect`. Nothing is wired to a route yet.
- The read-only policy pass runs as plain reads, not in a read-only transaction: on the one bun:sqlite
  connection a transaction would wait for the writer. Writes stay in `BEGIN IMMEDIATE` transactions.
- Go map JSON (`Summary`, `PublicKey`) is written with sorted keys, as `json.Marshal` does.
- `lookup.go`'s context value is a `Context.Reference` (`withLookupState`, `markLookupFailed`, `lookupFailed`).
- Go's standard library behaviour the auth code relies on is reproduced in `web.ts` (`goToLower`,
  `goEqualFold`: simple case mapping, so U+0130 lowers to "i" and a final sigma to σ, unlike
  `toLowerCase`) and `godecode.ts` (`decodeFirst`: `json.Decoder.Decode`). `validEmail` checks a
  domain literal with `net.ParseIP`'s rules, as `net/mail` does.
- SMTP over TLS to an IP-address host sends no SNI (Bun refuses an IP as `servername`); the certificate is
  still checked against the IP, as Go checks its IP SANs. Go sends no SNI for an IP either.
- A magic-link `Deliver` fails with any `{ message }` (Go's `error`); identity-provider failures are the
  tagged `IdPError`.
- `firstRunLink` reports a failure to record the link as `FirstRunRecordError` carrying the link id, where Go
  returns the id beside the error.

## Left undone

- Routing: the browser layer, local sign-in and the admin access API are not served by `src/http/Routes.ts`
  (that is the web/admin units' work). `Auth.require` still serves API keys and `--no-auth` only.
- `sendEmail` is tested against the fake server in `email.test.ts` only (STARTTLS by IP, and the deadline);
  implicit TLS, AUTH PLAIN and the reply categories have no SMTP test (Go has none either).
