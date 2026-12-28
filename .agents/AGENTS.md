# Project Guidelines

- **Where Work Goes**: The application is in `src/`, with its data and web files in `assets/`. The runtime release scripts are in `scripts/runtimes/`. `docs/architecture.md` says how the code fits together.
- **Package Management & Execution**: Use only `bun` (never `pnpm`, `npm`, or `yarn`). Write scripts in TypeScript unless they must run before Bun is installed.
- **Consistent Code Style**: Follow the code style in `CONTRIBUTING.md` and the established naming when adding or changing code. Keep related declarations consistent and resolve nearby inconsistencies when the change remains focused.
- **Contributor-Focused Writing**: Write comments and documentation for future contributors, including engineers and AI agents. Explain only durable context that helps readers understand intent, constraints, or non-obvious behavior. Do not mention prior conversations, implementation narratives, or temporary decision history. Runbooks may document specific incidents and observed errors when operationally useful.
- **Concise Documentation**: Keep comments and documentation succinct. Remove or consolidate text that repeats the code, nearby documentation, or other tests.
- **Intentional Testing**: Test core business behavior and meaningful boundaries. Prefer reusable fixtures and in-memory SQLite databases for stateful behavior. Use focused mocks only when they isolate a specific external boundary.
- **Nonredundant Test Coverage**: Before adding tests, inspect existing coverage and extend or consolidate it where practical. Avoid duplicate assertions and tests that only restate implementation details.
- **Data Compatibility**: `docs/versioning.md` says what is stable before 1.0, and nothing more is promised. Change the database by appending a migration in `src/store/schema.ts`. Call out any on-disk, API or CLI change in the changelog. Do not keep obsolete options or formats.
- **Standalone Distribution**: Distributed CLI binaries must not depend on shells, general-purpose host utilities, or local compiler toolchains. Build native runtimes only in CI from pinned, verified sources and package them as intentional release artifacts.
