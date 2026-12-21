<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Porting LocalBase to Effect

The Go build is the specification. The Effect build (Effect 4.2, Bun) must behave the same: same CLI, flags, output,
HTTP API, status codes, error envelopes and messages, files on disk, database rows, and web UI. A user must be able to
stop one build and start the other against the same root and notice nothing. Where the Effect build deliberately
differs, the unit's notes (below) say so and why.

## Layout

Code for a Go package lives at the same path under `effect/src`, without `internal/`:

| Go                       | Effect                              |
| ------------------------ | ----------------------------------- |
| `internal/store`         | `effect/src/store/`                 |
| `internal/gateway/infer` | `effect/src/gateway/infer/`         |
| `cmd/localbase`          | `effect/src/cmd/`                   |
| Go tests in that package | `effect/test/<same path>/*.test.ts` |

`effect/src/main.ts` stays the entry point. The chat slice that predates this layout (`src/auth`, `src/catalog`,
`src/config`, `src/http`, `src/inference`, `src/observability`, `src/runtime`, `src/Server.ts`) moves into the new
layout when the unit that owns that Go package is ported:

| Existing                      | Owner unit    |
| ----------------------------- | ------------- |
| `src/observability/*`         | obs           |
| `src/config/Root.ts`          | root          |
| `src/catalog/*`               | catalog       |
| `src/auth/*`                  | auth          |
| `src/runtime/*`               | runtime       |
| `src/config/GatewayConfig.ts` | conf          |
| `src/http/*`                  | gateway-httpx |
| `src/inference/*`             | gateway-infer |
| `src/Server.ts`               | gateway       |

Until then, leave them alone, apart from changing imports when a module they use moves.

Go packages that exist only to make up for the Go standard library map to built-ins and are not ported as modules:
`uuidv4` → `crypto.randomUUID()`, `syncfile` → Node/Bun fs with fsync, `third_party/norm` → `String.prototype.normalize`.
Port only what the callers need. `jsjson` is the opposite: it reproduces JavaScript's JSON behaviour in Go, so in TS it
is mostly `JSON.parse`/`JSON.stringify`. Check its tests to see which cases still need code.

## Effect conventions

Read `effect/node_modules/effect/ai-docs/` (Effect 4's own guides) and copy the patterns in the existing slice:

- Services: `class X extends Context.Service<X, Shape>()("localbase/X") { static layer = Layer.effect(...) }`.
- Functions that do work: `Effect.fn("x.y")(function* () { ... })`, which also creates a span.
- Expected failures are typed: `Data.TaggedError` (or `Schema.TaggedErrorClass` when the error crosses a boundary).
  Never `throw` from effectful code. Defects are bugs.
- Configuration: `Config.String`/`Config.Int`/… for environment variables, typed settings passed in layers.
- Resources: `Effect.acquireRelease`, scopes and finalizers, never manual try/finally around effects.
- HTTP: `effect/unstable/http` (`HttpRouter`, `HttpServerResponse`, `HttpClient`). SQL: `effect/unstable/sql` with
  `@effect/sql-sqlite-bun`. CLI: `effect/unstable/cli`. Processes: `effect/unstable/process`.
- Logs: `Effect.log*` with annotations. Event names match Go's `eventName` values.
- Pure logic (parsers, validators, state machines, formatters) stays plain TypeScript functions, tested directly.
- `tsconfig.json` is strict (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`). No `any`, no `as never`,
  no `@ts-ignore`. A narrow `as` with a comment is acceptable at a real boundary.
- Every source file starts with the two SPDX lines (see any existing file). Prettier settings are in `.prettierrc.json`.

## The database

`internal/store/migrations/*.sql` and `internal/store/goschema.go` stay the source of truth for the schema until the
switchover. The Effect store applies the same SQL and keeps the same bookkeeping rows as Go, so a database either
build creates or migrates is accepted by the other. The Effect build takes over writes (keys, config, usage,
audit, …) with the same rows, transactions and pragmas Go uses. Read `internal/store` closely: busy handling,
held files, WAL files and permissions all matter.

## Tests

Port the Go tests for the unit as Bun tests. They are the specification. Test the same behaviour, not the same
helpers; table tests become `test.each` or loops. Reuse Go test data and golden files by path from the repository
rather than copying them (see `test/fixture.ts` for `REPO`). Tests that need a gateway use the Go fake backend as
`test/fixture.ts` does. Tests must not touch the real user root (`~/.local/share/local-base`), the user's running
service, or fixed ports.

`bun run check` (prettier, tsgo, all tests) must pass before you commit.

## Unit notes

Every unit adds `effect/docs/port/<unit>.md`: what was ported, which Go tests were ported (and which were not, and
why), deliberate differences, and anything left undone. Keep it factual and short. Do not edit another unit's notes.

## Development isolation

Use a temporary data root and dedicated ports for integration tests. Keep the running service and its data directory untouched. Document any new dependencies in the unit notes.
