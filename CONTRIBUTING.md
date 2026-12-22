# Contributing to LocalBase

Thanks for helping. New work goes in the Go module at the top of the repository (`cmd/`, `internal/`, `test/`, `tools/`). [DEVELOPMENT.md](DEVELOPMENT.md) explains how the code fits together.

Bug fixes and docs are welcome straight away. For a larger change, open an issue first so we can agree the approach before you spend time on it.

## Set up

You need git and Go 1.21 or newer, which fetches the exact toolchain in [`go.mod`](go.mod) by itself. The Makefile uses that toolchain's `gofmt`, because an older one on your `PATH` can disagree with CI. [Bun](https://bun.sh) is needed only for `make ui`, using the version in `package.json`. No GPU, models or runtimes are needed for the normal tests.

```sh
git clone https://github.com/timsexperiments/LocalBase.git
cd LocalBase
make check
```

For linting, `make ui` and release rehearsal, `make bootstrap` installs the pinned tools (golangci-lint, gitleaks, actionlint, syft, Bun, mdBook) into `.cache/tools`, verified by checksum. It needs no sudo and changes nothing outside this checkout.

The first `make check` downloads Go modules and compiles dependencies. From an empty cache it took about a minute on an Apple Silicon Mac. On Linux, CI runs the same Go checks; `make` itself has only been run on macOS so far, so please report anything that differs.

## Commands

| Command | What it does |
| --- | --- |
| `make bootstrap` | Install the pinned tools into `.cache/tools` |
| `make build` | Build `local-base` |
| `make run` | Run a gateway on a throwaway root in `.scratch/` (`PORT=26400` by default, runtimes on 26410-26414) |
| `make test` | Unit tests |
| `make race` | Unit tests with the race detector, as CI runs them |
| `make contract` | Black-box HTTP contract suite against the Go gateway |
| `make ui` | Installs JavaScript dependencies, then checks the compiled CSS is current and runs the browser JavaScript tests |
| `make lint` | golangci-lint, as CI runs it |
| `make fmt` | Format Go code |
| `make check` | Format, vet, repo guards and unit tests |
| `make rehearse` | Rehearse a release from local artifacts. Publishes nothing |
| `make docs` | Build the documentation site into `.cache/docs-site/book` |
| `make soak-smoke` | One soak cycle against fake backends, about 2 minutes. `make soak` runs for 30 minutes and `make soak-race` adds the race detector. See `docs/internals/reliability.md` |

`make hooks` optionally runs the fast checks before each commit.

`scripts/tailwind.sh` has pinned CSS tools for macOS ARM64 and Linux x86-64 only, so `make ui` won't run on other platforms.

## Linting

CI runs golangci-lint v2.15.0 with `.golangci.yml`. To run it locally: `make bootstrap`, then `make lint`.

`docs/internals/lint-baseline.md` lists findings that haven't been reviewed. **It isn't a clean bill of health:** it includes real unchecked errors, and they're excluded rather than fixed. New code is still held to the rules. The one gap is a new call to a function already listed for that file, so don't rely on the linter to catch that.

## Never touch a real install

Tests and experiments must never use your real data directory, service or port.

- **Use a scratch root:** `--root` pointing at a throwaway directory. `make run` does this.
- **Use a scratch port:** anything in 24000-29999. The default real gateway is on 2273. Set the runtime ports too, such as `--llm-port`, because their defaults (`18000` and up) belong to a real install.
- **Don't run `local-base start`, `stop`, `restart` or `uninstall` casually.** They manage a user service, and `uninstall` deletes data.
- **Mind your memory.** A scratch gateway loading a model can make a real gateway on the same machine evict its own.

## Code style

LocalBase is the Effect and Bun application in [`effect/`](effect/). New work goes there.

**Structure**

- An operation lives in its domain directory and does its own validation, auditing and telemetry. The API, the UI and the CLI only read input, call it, and present the result.
- A helper that two directories need goes in `effect/src/shared/`. Look there before writing one.
- Failures are tagged errors in the Effect's error channel. Use `throw` only for a programming mistake.
- Name operations with `Effect.fn("area.operation")`. That makes the trace span, so don't time or log the same thing by hand.
- Provide dependencies as services and layers, not module-level state.

**Comments**

- Prefer a clearer name or a smaller function to a comment. If a comment runs long, simplify the code.
- Write one only for what the code can't show: a constraint, a security rule, a surprising platform behaviour.
- Describe the code as it is now. Leave out history, authorship, ticket numbers and comparisons with other implementations.

**Tests**

- Test behaviour a user or caller depends on. Don't pin source text or repeat a case another test covers.
- Use `test.each` when cases differ only in data.
- Take temporary roots, databases, servers and cleanup from the shared fixtures in `effect/test/`.

## Pull requests

- Keep each PR to one change, and say what it changes and why.
- Say what you ran and what happened. If you couldn't test something, say so; that's useful, not a failing.
- Add or update tests for behaviour changes, and docs for anything user-visible.
- Add a line to `CHANGELOG.md` under `[Unreleased]` for user-visible changes.
- Note any change to the database, on-disk files, `/v1` API or CLI flags. See [compatibility](#compatibility).
- CI must be green: `go-checks` is the required check.

**Commits and titles:** use an imperative summary that says what changed, such as `Refuse models that can never fit`. PR titles can use a type prefix: `fix:`, `feat:`, `docs:`, `ci:`. Branches are `type/short-description`.

**Licensing:** contributions are accepted under AGPL-3.0-or-later: inbound = outbound. New source files carry SPDX headers; see any file in `scripts/release/`.

## Compatibility

Existing data directories must keep working, and a rollback must stay a binary swap. Don't change the database schema or migration journal without discussing it first. The Go gateway must also keep the HTTP contracts existing clients use.

## How to...

### Add a model to the catalog

The built-in catalog is deliberately small: models tested on real hardware, with one chat model per memory band and one model per job. Please [request a model](.github/ISSUE_TEMPLATE/model_request.yml) before doing the work, because a maintainer has to approve catalog changes. Anyone can already use other models through imports or [their own catalog entries](docs/user-catalog.md).

1. Add a JSON file under `internal/catalog/data/<kind>/` and list it in `internal/catalog/data/order.txt`. The order breaks recommendation ties.
2. Run `go run ./tools/catalog-feed`. It regenerates the published feeds, `catalog/feed.json` and `catalog/feed-v2.json`.
3. Use facts only: license, revision, sizes, hashes, context window and tasks. No quality claims or benchmark rankings. Memory figures must state whether they're measured or estimated.
4. Run `make test`.

### Add an API route

1. Add it to `routeTable` in `internal/gateway/routes.go`, with `guarded: true` and its `permission`: the table wraps the handler in `s.guard` and builds the mux from it. Permissions are listed in `internal/auth/auth.go`.
2. Errors use the OpenAI envelope. Transient failures are 503 or 429 with `Retry-After`; permanent ones are 4xx.
3. If the browser needs it, give the route its `ui` methods in the same table (or `uiSub` for the paths under it). `allowedUIRoute` in `internal/gateway/ui_routes.go` reads them.
4. Add a contract test in `test/contract/`, and list the route in [docs/api.md](docs/api.md).

### Add a UI page

1. Add a template in `internal/web/templates/` and a handler in `internal/web/`.
2. Register it in `internal/web/web.go`: `u.need("<permission>", handler)` for reads, and `u.mutating("<permission>", handler)` for changes, which adds the CSRF check.
3. If you changed Tailwind classes, run `scripts/tailwind.sh` and commit `app.css`.
4. Add browser logic as small files in `internal/web/static/js/`, with tests in `tools/jstest/`. There's no Node or npm build. Product copy names no specific models.

To see pages with fixture data, run:

```sh
LOCALBASE_CONTRACT_SERVE_UI=26401 go test ./test/system -run TestServeForUI
```

### Write a test

- **Unit tests** live beside the code. Prefer real behaviour over mocks; fakes exist only at real boundaries, such as `internal/runtime/fakebackend`.
- **Contract tests** in `test/contract/` drive a real gateway over HTTP on a scratch root. All writes go through `test/harness/fsguard`, and `TestNoUnguardedWrites` enforces that.
- **Pinned tests** compared the Go and TypeScript gateways until TypeScript was retired; they now check Go's answers against goldens in `testdata/golden/<platform>/` (darwin-arm64 and linux-amd64), on the lab build with a fixed host. Record them again with `LOCALBASE_UPDATE_GOLDEN=1` when a change is intended, and say why in the PR.
- **Real inference** is opt-in through `LOCALBASE_CONTRACT_*` variables and is never required for a PR.
- **A test that sends more than a few thousand requests** goes through `testutil.Flood`, which keeps its connections and stops itself if it can't. Closed connections hold local ports that everything on the machine shares, so a flood that opens one per request can make other programs' connections fail.
- **Goldens** in `testdata/` were recorded from the TypeScript code and are now Go's own. A change to one is a behaviour change: say why in the PR, and reviewers read the diff.

For a parser of anything from outside, add a fuzz target to `scripts/fuzz.sh`. `go test` runs its seeds, and the script searches for new inputs on demand.

## Community

This project follows the [Code of Conduct](CODE_OF_CONDUCT.md). See [SUPPORT.md](SUPPORT.md) for help, and [SECURITY.md](SECURITY.md) to report a vulnerability.
