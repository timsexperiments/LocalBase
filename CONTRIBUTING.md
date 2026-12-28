# Contributing to LocalBase

Thanks for helping. Bug fixes and docs are welcome straight away. For a larger change, open an issue first so we can agree the approach before you spend time on it.

LocalBase is one TypeScript application, built with [Effect](https://effect.website) and [Bun](https://bun.sh). [The architecture](docs/architecture.md) explains how it fits together and where to add things.

## Set up

You need git, `make` and the Bun version in [`package.json`](package.json). You don't need a GPU, a model or a runtime.

```sh
git clone https://github.com/timsexperiments/LocalBase.git
cd LocalBase
make bootstrap
make check
make run
```

`make bootstrap` installs the pinned tools into `.cache/tools`, verified by checksum. It needs no sudo and changes nothing outside the checkout.

| Command | What it does |
| --- | --- |
| `make check` | Formatting, types, repo guards and generated files |
| `make test` | The tests. Run this and `make check` before you open a pull request |
| `make format` | Format the code |
| `make run` | Run a gateway on a throwaway data directory in `.scratch/` |
| `make build` | Build the executable |
| `make css` | Rebuild the stylesheet after changing Tailwind classes |
| `make e2e` | Test the web interface in a real browser |
| `make docs` | Build the documentation site |
| `make rehearse` | Rehearse a release. It publishes nothing |
| `make hooks` | Run the fast checks before each commit |

`make help` lists them all. To run one test file, use `bun test <path>`.

**For changes to the installer, the service or upgrades on Linux,** run `bun test/platform/linux-check.ts`. It needs Docker, and takes the whole journey in throwaway Ubuntu, Debian and Fedora containers with systemd. Name one, such as `debian`, to run only that. `--arch x64` runs the x86-64 build, and with `--models` it downloads about 1 GB for each one and runs real models.

**For changes to runtimes, memory or model launches,** run `bun test/platform/models-check.ts` on a Mac with Apple Silicon. It runs a real model of every kind on a throwaway data directory, and prints a table. It downloads about 15 GB, or less with `--models <dir>`, which copies the files you already have.

**For changes to transcription,** run `bun test/platform/voice-check.ts` on a Mac. It takes about half a minute: silence, noise, names, times and other languages through the real whisper-server.

## Never touch a real install

Tests and experiments must never use your real data directory, service or port.

- **Use a scratch data directory:** `--root` pointing at a throwaway directory. `make run` does this.
- **Use scratch ports:** anything in 24000-29999. A real gateway is on 2273, and its runtimes are on 18000 and up, so set `--runtime-port-base` as well as `--port`.
- **Don't run `local-base start`, `stop`, `restart` or `uninstall` casually.** They manage a user service, and `uninstall` deletes data.
- **Mind your memory.** A scratch gateway loading a model can make a real one on the same machine stop its own.

## Code style

**Structure**

- An operation lives in its domain directory and does its own validation, auditing and telemetry. The API, the UI and the CLI only read input, call it, and present the result.
- A helper that two directories need goes in `src/shared/`. Look there before writing one.
- Failures are tagged errors in the Effect's error channel. Use `throw` only for a programming mistake.
- Name an operation with `Effect.fn("area.operation")` when someone reading a trace would look for it, such as a load, a download or a wait. That makes the trace span, so don't time or log the same thing by hand. Use `Effect.fnUntraced` for everything else, and for what only commands run, because only the gateway exports traces.
- Provide dependencies as services and layers, not module-level state.

**Comments**

- Prefer a clearer name or a smaller function to a comment. If a comment runs long, simplify the code.
- Write one only for what the code can't show: a constraint, a security rule, a surprising platform behaviour.
- Describe the code as it is now. Leave out history, authorship, ticket numbers and comparisons with other implementations.

**Tests**

- Test behaviour a user or caller depends on. Don't pin source text or repeat a case another test covers.
- Use `test.each` when cases differ only in data.
- Take temporary roots, databases, servers and cleanup from the shared fixtures in `test/`.

## Pull requests

- Keep each one to a single change, and say what it changes and why.
- Say what you ran and what happened. If you couldn't test something, say so. That's useful, not a failing.
- Add or update tests for behaviour changes, and docs for anything a user sees.
- Add a line to `CHANGELOG.md` for user-visible changes.
- Point out any change to the database, files on disk, the `/v1` API or CLI flags. See [what is stable](docs/versioning.md).
- CI must pass. `checks` is the required check.

**Titles and commits:** say what changed, in the imperative, such as `Refuse models that can never fit`. A type prefix is fine: `fix:`, `feat:`, `docs:`, `ci:`. Name branches `type/short-description`.

**Licensing:** contributions are accepted under AGPL-3.0-or-later: inbound = outbound. New source files carry SPDX headers, like the existing ones.

## Add a model to the catalog

The built-in catalog is deliberately small: models tested on real hardware, with one chat model for each size of machine and one model for each job. Please [request a model](.github/ISSUE_TEMPLATE/model_request.yml) before doing the work, because a maintainer has to approve catalog changes. Anyone can already use other models through [imports or their own catalog entries](docs/user-catalog.md).

1. Add a JSON file under `assets/catalog/<kind>/` and list it in `assets/catalog/order.txt`. The order breaks ties between recommendations.
2. State facts only: license, revision, sizes, checksums, context window and tasks. Leave out quality claims and benchmark rankings, and say whether a memory figure is measured or estimated. See [adding a measurement](docs/memory-calibration.md#adding-a-measurement).
3. Run `bun scripts/catalog-feed.ts` to regenerate the published feed, then `make check`.

To remove a model, move its file to `assets/catalog/former/` and its line to `former/order.txt`, so the feed keeps describing it.

## Generated files

| File | Regenerate it with |
| --- | --- |
| `docs/api-reference.md` | `bun scripts/openapi-docs.ts`, after changing `assets/openapi.json` |
| The variables in `docs/configuration.md` | `bun scripts/environment-docs.ts`, after changing `src/conf/environment.ts` |
| `catalog/feed-v2.json` | `bun scripts/catalog-feed.ts`, after changing the catalog or the memory measurements |
| `assets/backends/llama.cpp-architectures.json` | `bun scripts/llama-architectures.ts`, after moving the llama.cpp pins |
| `assets/web/static/app.css` | `make css`, after changing templates or styles |

Add `--check` to the first three to see whether the file is current without writing it.

## Community

This project follows the [Code of Conduct](CODE_OF_CONDUCT.md). See [SUPPORT.md](SUPPORT.md) for help, and [SECURITY.md](SECURITY.md) to report a vulnerability.
