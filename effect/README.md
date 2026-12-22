<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# LocalBase application

This directory holds LocalBase: the gateway, the web interface and the CLI, built as one executable with [Effect](https://effect.website) and Bun.

- **To use LocalBase,** start with the [main README](../README.md) and [installation](../docs/install.md).
- **To use it from code,** see the [Vercel AI SDK guide](AI-SDK.md), [coding agents](docs/coding-agents.md) and the [API guide](../docs/api.md).
- **To change it,** see [CONTRIBUTING.md](../CONTRIBUTING.md) and the [architecture](../docs/architecture.md).

## Commands

You need the Bun version pinned in [package.json](package.json).

```sh
bun install --frozen-lockfile
bun run check       # Prettier, the type checker and the tests
bun run format
bun run build       # dist/local-base
```

`bun run test:sdk` checks the API with real client libraries, against a fake backend. The [coding agent benchmark](docs/agent-benchmark.md) measures a real model.

To run what you built without touching a real install, use its own data directory and ports:

```sh
root=$(mktemp -d)
./dist/local-base --root "$root" init
./dist/local-base --root "$root" serve --port 26400 --runtime-port-base 26410
```

## Layout

| Path | Contents |
| --- | --- |
| `src/` | The application. Its entry point is `src/main.ts` |
| `assets/` | Built-in catalog, backend definitions, runtime pins, OpenAPI document, templates, styles and page scripts |
| `test/` | Tests, laid out like `src/`. `test/browser` drives a real browser |
| `scripts/` | Build, packaging, release signing and the generators for the API reference and the catalog feed |
| `bench/` | The coding agent benchmark |
| `licenses/` | License texts for the runtime inside the executable |
