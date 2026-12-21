<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# LocalBase on Effect and Bun

This experimental build includes the LocalBase CLI, web UI, inference gateway, model manager and user service.
It uses the same catalog, SQLite schema and model formats as the Go implementation. **It can write to the data
directory.** Try it with a separate root and port. Keep the Go installation for everyday use while the Effect
build is a preview.

[Connect the Vercel AI SDK](AI-SDK.md) for text, structured output, tools, embeddings, decisions, images, audio and video. Run `local-base connect ai-sdk` for a server-side example.

[Find and install models](../docs/user-catalog.md) from the catalog, Hugging Face, custom links or local files. Use the [coding benchmark](docs/agent-benchmark.md) to check tool use.

## Plan a local task without changing the machine

These commands need an Effect build that includes them. If `local-base --help` does not list them, use the path to a compiled executable from this source.

```sh
local-base --non-interactive --json models recommend --task coding --api chat-completions --max-weights-mb 5000
local-base --non-interactive --json models recommend --task transcription
local-base --non-interactive --json models recommend --task embeddings --model qwen3-embedding-0.6b-q8_0
```

Choose `chat`, `coding`, `embeddings`, `decisions`, `transcription`, `speech`, `image`, `image-edit` or `video`. Coding filters for tool calling. It does not benchmark coding quality. Existing `--kind` recommendations remain separate.

Agents should check `data.status` even when the command exits successfully.

- `candidate` identifies a model to review. Prefer files already present, then qualified entries, then the smallest additional transfer. Review provenance, license notes and `unchecked` before provisioning. File presence is based on size, not a checksum verification.
- `no_match` means no candidate passed. Inspect each model's `reasons` and `restriction`. An empty list means no catalog entry matched the task.
- `unsupported_api` means stop before installing. Use `--api responses-stateful` to identify clients requiring saved conversation state. An agent can still administer LocalBase through the CLI.

The weight limit uses decimal MB. Zero requires files already present. Runtime downloads, staging space and client setup are separate. Estimates use reference settings, with live system reserves on unified memory. Separate accelerator placement and model execution require independent verification. Before using a model for a business job, test it on representative inputs and review its license.

For a fresh installation preview the defaults, then edit the document and review the plan. Use a new output filename. For an existing installation export saved settings with `config show` instead.

```sh
local-base config show --defaults > local-base.toml
local-base config validate --file local-base.toml
local-base --json config plan --file local-base.toml --detailed-exit-code
```

The detailed plan exits 2 for changes or pending activation, 0 for no changes and 1 for errors. These commands neither install weights nor start a service. See [applying configuration](../docs/declarative-config.md) for restart behavior. After provisioning, verify a real task. Gateway health alone cannot confirm that a model works.

## Provision and switch models

Start with a preview. It reports the proposed model, additional weight bytes, memory constraints and default changes. Supply the same limits when applying. The second command can download files, start a persistent user service, fetch a runtime and switch the resident model, which can affect other clients. Review the model and license before applying.

```sh
local-base --non-interactive --json models provision --task embeddings --max-weights-mb 1000 --start-and-check
local-base --non-interactive --json models provision --task embeddings --max-weights-mb 1000 --start-and-check --model qwen3-embedding-0.6b-q8_0 --apply
```

- Apply requires an exact model ID. The example assumes the preview returned that ID. Check `data.status` and `data.recommendedModelId` first.
- Without `--start-and-check`, apply verifies model files and saves the selection. Use `--select-only` to preserve the default. Embeddings and decisions always preserve the chat default.
- With `--start-and-check`, chat, coding, embeddings and decisions make a test request to the selected model using a temporary key. Coding checks text inference. Verify tool quality separately. A failed probe returns an error and leaves verified files, selections and any started service in place. Inspect `status` and `doctor` before retrying. Media models currently support file verification only.
- To switch to an existing model, use `--max-weights-mb 0` and its exact ID. To try a newer model, provision its ID with `--select-only`, verify it, then repeat without that flag. Keep the old model selected for rollback until the replacement meets your quality target.
- Use `local-base connect` for client configuration. Provisioning never creates a permanent client key.

## Stateless Responses preview

The Effect gateway accepts `POST /v1/responses` with the same chat permission, admission controls and usage accounting as Chat Completions. Send a model ID and a string or list of text messages in `input`. The gateway also accepts JSON Schema output, function definitions, function calls and text function results. The client executes functions and resends the full history. Streaming uses named server-sent events. The gateway limits accumulated stream data to its response body limit.

```json
{"model":"qwen3.5-4b-q4_k_m","input":"Reply with OK.","store":false,"stream":true}
```

Conversation storage, previous response IDs, hosted tools and multimodal inputs are unsupported. Use `--api responses` for this subset. Run `local-base connect codex` for a preview configuration tested with Codex CLI 0.179.0. See the [coding agent checks](docs/coding-agents.md) for setup, OpenCode settings and limitations. See the local gateway's `/openapi.json` for parameters.

## Review cleanup before deleting anything

```sh
local-base --json models remove-weights qwen3-embedding-4b-q4_k_m
local-base --json backup --dry-run
local-base --json reset --dry-run
local-base --json uninstall --dry-run
```

The first command lists file paths, logical bytes and blockers. To remove weights, stop the gateway and deselect the model through configuration. Check the preview again, then add `--yes`. Removal only covers unselected built-in weights. Shared files, modified catalog definitions, links and unexpected sizes block removal. Use `models delete` for imported models.

Reset replaces the database, including settings and keys, while retaining model files. Uninstall removes the managed service and entire data root, including logs and weights. External backups, client settings and the executable remain. Before confirming either action with `--yes` in place of `--dry-run`, create a backup and check it with `restore --dry-run <archive>`. Backups can contain secrets.

## Windows x64 preview

The native Effect build runs the foreground gateway, web UI, OpenAI-compatible API, CPU chat and embeddings on Windows 11 x64. It needs neither WSL nor a separate Bun installation. The CPU preview also supports Whisper transcription, DreamShaper image generation and speech with imported Kokoro GGUF weights and a matching voice.

1. Install the [Microsoft Visual C++ x64 Redistributable](https://aka.ms/vc14/vc_redist.x64.exe) for the CPU backend. A missing runtime can cause llama-server to exit with status 53.
2. Download `local-base-windows-x64.zip` and `checksums.txt` from the same official release. In PowerShell run `Get-FileHash .\local-base-windows-x64.zip -Algorithm SHA256` and compare the full hash with the ZIP entry. Extract it to a private, permanent folder. This checks file integrity. The preview has no Windows publisher signature. SmartScreen may warn and Smart App Control or company policy can block it. Leave those protections enabled.
3. Open PowerShell in that folder as your normal user and run

```powershell
.\local-base.exe init
.\local-base.exe doctor
.\local-base.exe serve --host 127.0.0.1
```

Open the one-time sign-in link printed in the terminal. Choose a small chat model in the web UI. The first request downloads and verifies the pinned llama.cpp CPU runtime. Press Ctrl+C to stop. For another link, run `.\local-base.exe access login-link` in a second terminal.

LocalBase stores its database and models under `%LOCALAPPDATA%\LocalBase\data`. Keep the data on a local NTFS drive with access limited to your account, SYSTEM and Administrators. Use an absolute drive path with `--root` to select a different private folder.

For a per-user background gateway, stop the foreground command first. Run `.\local-base.exe start` to register a Task Scheduler task for your Windows account and start it immediately. It starts again at sign-in. Use `status` and `restart` to manage it. Running `stop` disables the task until you start it again. Keep the executable in the same folder.

CPU is the default. The experimental NVIDIA path requires an x64 driver reporting at least 551.61 through nvidia-smi. Check `doctor` and use `models backend <id> --set llama.cpp-cuda` for chat or `--set stable-diffusion.cpp-cuda` for images. Each CUDA package includes a separate verified runtime download. The FastWan 2.2 TI2V preview also requires experimental models enabled and explicit CUDA selection. CUDA and video have not been verified on Windows hardware.

Use `.\local-base.exe upgrade --check` to check availability. Release builds that trust `localbase-release-1` can use `.\local-base.exe upgrade` when a newer signed release exists. If your build predates that key, stop the gateway and install the verified ZIP manually. Keep the previous ZIP for rollback. The updater signature is separate from Windows publisher verification.

To build from source on Windows, run `bun install --frozen-lockfile` and `bun run build` in the repository's `effect` directory. The executable is `dist\local-base.exe`. Run `bun scripts/windows-smoke.ts` to exercise it with disposable data. Append `dist\local-base.exe --service` to also test Task Scheduler on a machine with port 2273 free. On a Mac or Linux release host, `bun run package --windows-only` builds the Windows ZIP, source archive and checksums.

## Try it locally

From the repository root, use the Bun version pinned in [package.json](package.json). Go is needed for the
fake backend, parity tests and benchmark. The compiled executable includes the UI and Bun runtime. Inference
still requires the appropriate models and backend binaries.

```sh
cd effect
bun install --frozen-lockfile
bun run build
root=$(mktemp -d)
./dist/local-base --root "$root" init
./dist/local-base --root "$root" serve --port 2274
```

Open the one-time sign-in link printed by `serve` on this computer and choose a model.
Stop the foreground process with Ctrl-C.
Keep the path in `$root` to reuse the same settings and downloads. Run `./dist/local-base --help` for commands.
The compiled program ignores project-local `.env` and `bunfig.toml` files. Pass environment settings explicitly.

## Verify a change

Run these commands from this directory.

```sh
bun run check
bun run build
LOCALBASE_E2E_BINARY="$PWD/dist/local-base" ../scripts/contract.sh
bun run bench --quick
```

The first command checks formatting, TypeScript and Bun tests. The [Go suites](docs/port/e2e.md) exercise the
compiled executable. Real inference cases need matching model and runtime fixtures. Check the skipped tests
before interpreting a passing run.

The benchmark creates a temporary lab root, builds the Go gateway and fake backend, then measures Go,
Bun source and the compiled Effect gateway in sequence. Use `bun run bench` for full counts or
`bun run bench --only 'effect (compiled)'` for one target. A failed request fails the run.
Streaming latency includes the complete 200-token burst and queue time at 16 concurrent requests.
It measures gateway overhead. Use a real model to assess time to first token and generation speed.

## Observability

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to an OTLP/HTTP collector base URL before starting the gateway.
The gateway exports traces, logs and metrics. Prometheus can scrape `/metrics` with a key that has
`system:read` permission. See the [telemetry notes](docs/port/otlp.md) for sampling and per-signal settings.

## Prepare a local candidate

From a clean checkout, run `bun run build:candidate`. The build checks the version against Go, stamps
the commit and its date, disables development lab hooks and verifies the binary's reported identity.
It writes the host executable and a checksum under `dist/candidate/`.

```sh
(cd dist/candidate && shasum -a 256 -c SHA256SUMS && ./local-base --version)
```

This step does not publish, sign or notarize anything. Before distribution, verify the target platforms,
exercise real models for each advertised modality, and test installation, upgrades and rollback on
disposable roots. The release workflow packages Go and Effect separately. Review the
[implementation notes](docs/port/) for differences before switching builds.

## Rehearse distribution

Use a clean checkout with the pinned Bun runtime. From this directory, `bun run package` builds
macOS and Linux archives for arm64 and x64, an unsigned Windows x64 ZIP, a source archive of the same commit, and `checksums.txt`.
It prints a new output directory under `dist/`. Each archive contains the platform executable,
license, notices and this guide. Unix Effect archives use the prefix `local-base-effect-` and contain the same executable names as Go.
Download the installer from a release that includes both variants and use `LOCALBASE_VARIANT=effect sh install.sh` on every install or update. For side-by-side testing, set a separate `LOCALBASE_INSTALL_DIR`, `LOCALBASE_LICENSE_DIR`, data root and port.

For a local rehearsal on one platform run

```sh
archives="$(bun run package --host-only | tail -1)"
(cd "$archives" && shasum -a 256 -c checksums.txt)
../scripts/release/test-installer.sh "$archives"
```

The rehearsal uses a temporary home directory. It checks install, replacement, restoring the previous
executable, rejecting damaged archives, startup and authentication. Run the Go system suite too for
versioned upgrades and rollback. Both updaters verify release checksums with the pinned Ed25519 public key `localbase-release-1`. A local package rehearsal covers only its own artifacts. For distribution, review the complete GitHub draft and its provenance, then sign its final `checksums.txt` on the maintainer's Mac. From the `effect` directory, with `draft` pointing to the downloaded draft, run

```sh
bun --no-env-file scripts/sign-checksums.ts "$draft" localbase-release-1 --keychain
```

Upload only the resulting `checksums.txt.sig` to that draft and verify it before publication. Follow the [release checklist](../docs/release-checklist.md) for backup, review, signing and publication. An offline PEM can also be selected by setting `LOCALBASE_RELEASE_PRIVATE_KEY_FILE` to its private path and omitting `--keychain`. Keep the private key outside the checkout, CI and release assets.

On macOS, `bun run package --sign` requires the exact Developer ID Application certificate fingerprint
in `LOCALBASE_SIGN_IDENTITY`. To submit both signed ZIPs to Apple, set `LOCALBASE_NOTARY_PROFILE`
to the personal team’s notarytool Keychain profile and run `bun run package --sign --notarize`.
Only accepted submissions produce a `notarized` directory. Keep the receipts with the build.
No packaging command publishes a GitHub release or changes the installed service.

The paced benchmark sends four concurrent streams with four words each, spaced by 50 ms.
First content is measured from the start of the request to a complete event containing the first word.
The separate burst test measures completion of 200 tokens without backend pacing.
