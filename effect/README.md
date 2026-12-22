<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# LocalBase

LocalBase runs AI models on your own computer. One executable holds an OpenAI-compatible API, a web interface and a command line that downloads models and their runtimes, checks that each model fits in memory and runs the gateway as a user service. It is built with [Effect](https://effect.website) on Bun.

Prompts and outputs stay on your machine. Nothing is exported unless you [configure a collector](#telemetry).

macOS on Apple Silicon is the tested platform. See [what runs where](../docs/platforms.md) before using Linux or [Windows](#windows-x64-preview).

## Install and first run

On macOS or Linux, choose a [release](https://github.com/timsexperiments/LocalBase/releases) that lists a `local-base-effect-*` archive for your machine. Download its `install.sh`, read it, then run it. The script verifies checksums, never uses sudo and installs to `~/.local/bin`.

```sh
LOCALBASE_VARIANT=effect sh install.sh
local-base init
local-base start
local-base models install qwen3.5-4b-q4_k_m
local-base keys create --name quickstart
```

`start` serves `http://127.0.0.1:2273` and, the first time, prints a one-time sign-in link for a browser on the same computer. `local-base access login-link` makes another. `keys create` prints the key's secret once. API clients send it as a bearer token.

```sh
export LOCALBASE_API_KEY=<the secret>
curl http://127.0.0.1:2273/v1/chat/completions \
  -H "Authorization: Bearer $LOCALBASE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen3.5-4b-q4_k_m","messages":[{"role":"user","content":"Say hello."}]}'
```

The first request also downloads the model's runtime. `status`, `doctor`, `logs`, `stop` and `restart` manage the service. To run in the foreground, use `local-base serve`. `local-base <command> --help` lists every option.

## Use it

- `local-base connect` prints settings for other applications. [The Vercel AI SDK guide](AI-SDK.md) covers text, tools, embeddings, decisions, images, audio and video.
- [Coding agents with local models](docs/coding-agents.md) covers OpenCode and Codex.
- [Find and install models](../docs/user-catalog.md) from the catalog, Hugging Face, links or local files.
- The gateway describes its API at `/openapi.json`. `/v1/responses` is stateless: send the full history each time. Stored conversations and hosted tools are not supported.
- [Back up and restore](../docs/backup.md) settings with `local-base backup` and `local-base restore`.

### Models by task

`models recommend` changes nothing. `models provision` previews one model and, with `--apply` and its exact ID, downloads, verifies and selects it.

```sh
local-base models recommend --task coding --api chat-completions --max-weights-mb 5000
local-base models provision --task embeddings --max-weights-mb 1000
local-base models provision --task embeddings --max-weights-mb 1000 --model qwen3-embedding-0.6b-q8_0 --apply
```

Tasks are `chat`, `coding`, `embeddings`, `decisions`, `transcription`, `speech`, `image`, `image-edit` and `video`. The weight limit is in decimal MB and excludes runtime downloads. Add `--start-and-check` to start the service and send a test request to a chat, coding, embeddings or decision model. Scripts should add `--json` and check `data.status`.

## Configuration

Data lives in `~/.local/share/local-base`, or `%LOCALAPPDATA%\LocalBase\data` on Windows. `--root` or `LOCALBASE_ROOT` selects another directory, and each directory gets its own service.

`local-base configure` edits settings interactively. To manage them as a file, export, edit and apply a [declarative configuration](../docs/declarative-config.md).

```sh
local-base config show > local-base.toml
local-base config validate --file local-base.toml
local-base config plan --file local-base.toml
local-base config apply --file local-base.toml
```

`local-base reset` and `local-base uninstall` delete data. Preview them with `--dry-run`. `uninstall` removes the whole data directory, including downloaded models.

## Telemetry

Operations are Effect spans. To export traces, logs and metrics over OTLP/HTTP (protobuf), save a collector's base URL and restart the gateway.

```sh
local-base configure --defaults --no-create-key --otel-endpoint=http://127.0.0.1:4318
local-base restart
```

`--otel-headers` adds headers such as a collector's token, and `--otel-sample-ratio` sets the percentage of traces kept (default 100). `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG` and the trace and log variants of the endpoint and header variables override the saved settings. Metrics need the base endpoint. `/metrics` also serves Prometheus, to a key with `system:read`.

Never exported: prompts, model output, request and response bodies, file contents, API keys, tokens, passwords, cookies, HTTP headers and URL query strings. Attributes and log text are redacted again before they leave. OTLP headers go only to the collector, without following redirects or using a proxy.

The same events are written to `logs/events.jsonl` in the data directory. Read them with `local-base logs`. `local-base diagnostics` bundles redacted information for a bug report.

## Windows x64 preview

The preview runs the gateway, web interface, API, CPU chat, embeddings, Whisper transcription, image generation and Kokoro speech (with imported weights and a matching voice) on Windows 11 x64.

1. Install the [Microsoft Visual C++ x64 Redistributable](https://aka.ms/vc14/vc_redist.x64.exe). Without it, llama-server can exit with status 53.
2. Download `local-base-windows-x64.zip` and `checksums.txt` from the same release, compare `Get-FileHash .\local-base-windows-x64.zip -Algorithm SHA256` with the listed hash and extract to a private, permanent folder. The executable has no publisher signature, so SmartScreen may warn and company policy may block it. Leave those protections enabled.
3. In PowerShell in that folder, run

```powershell
.\local-base.exe init
.\local-base.exe doctor
.\local-base.exe serve --host 127.0.0.1
```

Open the printed sign-in link. Press Ctrl+C to stop. For a background gateway, run `.\local-base.exe start`, which registers a Task Scheduler task that also starts at sign-in. `stop` disables it. Keep the executable in the same folder.

Keep data on a local NTFS drive that only your account, SYSTEM and Administrators can access. CPU is the default. NVIDIA is experimental, needs driver 551.61 or later and is selected per model with `models backend <id> --set llama.cpp-cuda` or `--set stable-diffusion.cpp-cuda`. Video also needs experimental models enabled. CUDA and video are not verified on Windows hardware.

## Develop and test

You need the Bun version pinned in [package.json](package.json). From this directory:

```sh
bun install --frozen-lockfile
bun run check
bun run build
root=$(mktemp -d)
./dist/local-base --root "$root" init
./dist/local-base --root "$root" serve --port 2274
```

`check` runs Prettier, the type checker and the tests. The tests use temporary directories and a fake backend, so they need no models. `bun run format` formats, `bun run start` serves from source and `bun run test:sdk` checks the API with real client libraries. The [coding agent benchmark](docs/agent-benchmark.md) measures a real model. The compiled program ignores project-local `.env` and `bunfig.toml` files.

On Windows, `bun scripts/windows-smoke.ts` exercises `dist\local-base.exe` with disposable data. Add `dist\local-base.exe --service` to test Task Scheduler on a machine with port 2273 free.

## Build a release

From a clean checkout:

- `bun run build:candidate` builds this machine's executable, stamped with the commit, and writes it with its checksum to `dist/candidate/`.
- `bun run package` builds macOS and Linux archives, the Windows ZIP, a source archive and `checksums.txt` in a new directory under `dist/`. `--host-only` or `--windows-only` limits the targets.
- On macOS, `bun run package --sign` needs the Developer ID fingerprint in `LOCALBASE_SIGN_IDENTITY`. Adding `--notarize` needs a notarytool Keychain profile in `LOCALBASE_NOTARY_PROFILE`.

To rehearse installation and rollback on one machine, run

```sh
archives="$(bun run package --host-only | tail -1)"
../scripts/release/test-installer.sh "$archives"
```

None of these publishes anything. Follow the [release checklist](../docs/release-checklist.md) to review, sign and publish a release.
