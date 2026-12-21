<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: toml (internal/toml, internal/connect)

## Ported

| Go                                                               | Effect                                                                             |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `toml.Parse`, `ParseDocument`, `Document.Keys`                   | `src/toml/Toml.ts`: `parse`, `parseDocument`, `TomlDocument.keys`                  |
| `toml.Quote`, `Value`, `SortedKeys`                              | `quote`, `value`, `sortedKeys` (plus `compareBytes`)                               |
| `connect.Clients`, `Find`, `IDs`, `BaseURLs`, `NormalizeBaseURL` | `src/connect/Connect.ts`: `clients`, `find`, `ids`, `baseURLs`, `normalizeBaseURL` |
| `connect.Unusable`, `Groups`, `Checked`, client templates        | `src/connect/clients.ts`: `UNUSABLE`, `GROUPS`, `CHECKED`, `clientTemplates`       |
| `KeyToken`, `ModelToken`, `KeyEnv`, `NotRunLabel`                | `KEY_TOKEN`, `MODEL_TOKEN`, `KEY_ENV`, `NOT_RUN_LABEL`                             |

Both are pure modules (no services); failures are returned values: `TomlError` (message `line N: …`, as Go's)
and `InvalidBaseURL` (Go's message).

## Representation

- Integers are `bigint` (int64 range, out of range is an error as in Go), floats are `number`. The callers in
  `internal/conf` tell them apart (`port = 2273.0` is refused), so they must stay apart. `value(15n)` is `15`,
  `value(15)` is `15.0`, as Go's `Value(int64)` and `Value(float64)`.
- Tables are null-prototype objects, so `__proto__` or `constructor` are ordinary keys.
- Key order lives beside the values (a `WeakMap`, as Go keeps a pointer map), because a JavaScript object puts
  integer-like keys first and Go keeps source order.
- Rendered clients and snippets carry every field (empty strings and arrays instead of Go's omitted ones), plus
  `usesContext`. `clientJSON`, `snippetJSON` and `baseJSON` produce Go's JSON shape (omitempty fields left out,
  `usesContext` absent) for the CLI and web units.
- Template values are escaped with Go's `encoding/json` rules (`<`, `>`, `&`, U+2028, U+2029 escaped), not
  `JSON.stringify`'s.
- `normalizeBaseURL` follows Go 1.26.11's `url.Parse` by hand instead of WHATWG `URL`, which would change host
  case and drop ports. It works on the UTF-8 bytes as Go does: `strings.TrimSpace`'s spaces (U+0085 but not
  U+FEFF, unlike `String.prototype.trim`), `parseHost` with strict colons, a `[` only at the start, a bracketed
  host that must be IPv6 (`netip.ParseAddr`, zone rules included), no ASCII `%XX` in a host except `%25`, the
  host returned unescaped (`ex%C3%A9.com` → `exé.com`), and the path's `EscapedPath` over raw bytes.
  `splitHostPort`/`joinHostPort` follow `net.SplitHostPort`/`JoinHostPort`.

## Go tests ported

- `internal/toml/toml_test.go` → `test/toml/toml.test.ts`: `TestMatchesBun` (reads `internal/toml/testdata/cases.json`
  from the repo), `TestErrors` (7 documents), `TestDocumentKeyOrder`; plus tests for line numbers in errors,
  int/float separation, octal refusal (Go's number scanner has no `o`), strings and escapes, `quote`/`value`,
  byte-order `sortedKeys`.
- `internal/connect/connect_test.go`, `uses_context_test.go` → `test/connect/connect.test.ts`: all of
  `TestRenderEveryClient` (JSON parses, `sh -n`), `TestClientsSayWhetherTheyWereRun`, `TestNoModelNamedInFixedCopy`,
  `TestStrangeValuesStayValues` (runs the sh snippets with shadowed commands, in a temp dir), `TestBaseURLs`,
  `TestNormalizeBaseURL`, `TestFind`, `TestContextFigures`, `TestUsesContext`; plus JSON-shape and escaping tests.
- `TestNoModelNamedInFixedCopy` reads every catalog JSON under `internal/catalog/data` (built in and former)
  directly, because the Effect catalog module does not load the former entries (`catalog.LoadWithFormer`).

`normalizeBaseURL` was compared with a Go 1.26.11 harness over 182 inputs (bracketed hosts, zones, escapes in host and
path, strict colons, Unicode spaces); the results match. During the port the parser, `value`, `normalizeBaseURL`, `baseURLs` and the rendered clients were also compared
against the Go build on edge cases (a throwaway harness, not committed); they agree.

## Deliberate differences

- A host whose unescaped bytes are not valid UTF-8 (`https://%FF`): Go returns those bytes as they are, which a
  JavaScript string cannot hold, so they come back as U+FFFD (Go's JSON encoding of its result gives the same).
- Template marks are replaced by a regular expression built from the known mark names, which matches as
  `strings.NewReplacer` does (one left-to-right pass, unknown `@NAME@` left alone without consuming the next mark).
- `quote` turns a lone UTF-16 surrogate into U+FFFD, which is what Go's range over invalid UTF-8 yields.

## Not done

Nothing in these two packages. Their callers (`internal/conf`, `cmd/localbase/connect.go`, `internal/web/connect.go`)
belong to other units.
