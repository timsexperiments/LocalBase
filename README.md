# LocalBase

LocalBase runs AI models on your own computer and serves them through one OpenAI-compatible API, with a web interface on top. It downloads models and what they need to run, and checks that each one fits in memory before loading it.

It is a single executable for macOS, Linux and Windows. Your prompts and outputs stay on your machine, and there is no telemetry by default.

**Who it's for:** people who want local chat, embeddings, speech, images and video behind one endpoint on hardware they already own, and developers who want to point existing OpenAI clients at it.

> This guide covers 0.2.0. If the [latest release](https://github.com/timsexperiments/LocalBase/releases/latest) is still 0.1.0, these steps don't match it yet. [Build from source](#build-from-source) to try this version.

<!-- Screenshots to add: Chat; Models library; Get models; Running now; Studio landing; Image, Speech, Transcribe, Video and Decisions studios; Settings; Admin; Chat on a phone. -->

## Quickstart

**macOS on Apple Silicon is the tested path.** Read [what runs where](docs/platforms.md) before using Linux. On Windows, follow the [Windows x64 preview](docs/install.md#windows-x64-preview) instead of the first step.

```sh
# 1. Install. The script verifies what it downloads, never uses sudo and installs to ~/.local/bin.
curl --proto '=https' --tlsv1.2 -fsSLO https://github.com/timsexperiments/LocalBase/releases/latest/download/install.sh
less install.sh
sh install.sh

# 2. Start the gateway as a user service on http://127.0.0.1:2273.
local-base start

# 3. Download a small model (about 3 GB) and create an API key. Copy the secret it prints.
local-base models install qwen3.5-4b-q4_k_m
local-base keys create --name quickstart
export LOCALBASE_API_KEY=<the secret>

# 4. Chat.
curl http://127.0.0.1:2273/v1/chat/completions \
  -H "Authorization: Bearer $LOCALBASE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen3.5-4b-q4_k_m","messages":[{"role":"user","content":"Say hello."}]}'
```

Requests must name a model. The first one also downloads the model's runtime, so it takes longer. Models that reason before answering can spend a small `max_tokens` entirely on reasoning and return empty content, so leave room.

**The web interface:** `local-base start` prints a [one-time sign-in link](docs/first-run-sign-in.md), and `local-base access login-link` makes another. The link only works from a browser on the same computer. A phone or another computer needs an [identity provider](docs/authentication.md).

**Next:** [connect an app](docs/connect.md), [find another model](docs/user-catalog.md), or run `local-base models recommend` to see what fits your machine.

### Build from source

You need git and the [Bun](https://bun.sh) version in [`package.json`](package.json).

```sh
git clone https://github.com/timsexperiments/LocalBase.git
cd LocalBase
bun install --frozen-lockfile
bun run build
./dist/local-base --version
```

## Platforms and hardware

| Platform | Status |
| --- | --- |
| macOS, Apple Silicon | **First-class.** The development platform, and the only one where every type of model has a runtime |
| Linux x86-64 | Not qualified for everyday use. Chat has a Vulkan and a CPU runtime. Images and transcription need Vulkan. Video isn't supported. Install [what Linux needs](docs/install.md#what-linux-needs) first |
| Windows x64 | **Preview**, unsigned. CPU chat, embeddings, transcription, images and Kokoro speech. NVIDIA and video are experimental |
| macOS Intel, Linux ARM64 | The gateway runs, but no model runtime is packaged. You would have to supply your own, which nobody has tried |

[What runs where](docs/platforms.md) says what has actually been run. Not yet checked: real NVIDIA hardware, Macs with 8 or 16 GB, the service on a real Linux computer, and real phones and microphones.

**Memory** decides what you can run. The smallest chat model is planned at about 5 GB, and the larger ones at more than 20 GB. LocalBase also keeps at least 8 GiB free for the system, so even the smallest needs about 13 GiB free. `local-base doctor` reports what LocalBase sees, and `local-base models catalog --fits` lists what fits. See [the memory reserve](docs/memory-reserve-guide.md).

## Features

- **OpenAI-compatible API.** Chat completions, stateless Responses, embeddings, transcription, translation, speech, image generation and edits, and video jobs. See the [API guide](docs/api.md).
- **Decisions.** `POST /v1/decisions` and `POST /v1/systemone` answer structured questions about a state with choices, scores and yes/no probabilities.
- **Studio.** Pages for Chat, Image, Speech, Transcribe, Video and Decisions. Generation carries on when you leave the page.
- **Memory-safe loading.** A model that doesn't fit is refused, with the reason. When memory runs short, idle models are stopped first.
- **Model management.** A small tested catalog, plus [imports](docs/user-catalog.md) from Hugging Face, links and local files. One model of each type runs at a time.
- **Coding agents.** `local-base connect` writes settings for opencode, Codex CLI and others. See [coding agents](docs/coding-agents.md).
- **Operations.** Structured logs, a redacted diagnostics bundle, [backups](docs/backup.md), a [configuration file](docs/declarative-config.md), and optional [OpenTelemetry export and Prometheus metrics](docs/operations.md#telemetry).

## Security model

The gateway listens on `127.0.0.1` by default. To reach it from elsewhere, publish it through an authenticated HTTPS proxy or tunnel.

| Who | How they sign in | What they can do |
| --- | --- | --- |
| Apps | An API key from `local-base keys` | The permissions on that key. By default, inference and reading the model list |
| People in a browser | OpenID Connect (such as Google), Cloudflare Access or an emailed link, set up with `local-base access` | The permissions their provider or role gives them |
| You, on this computer | A [one-time link](docs/first-run-sign-in.md) | Everything |
| Anyone who can write to the data directory | The CLI | Everything. This is also the way back if you lock yourself out |

`--no-auth` is [for local development only](docs/no-auth.md) and must never be tunneled. See [authentication](docs/authentication.md) and [SECURITY.md](SECURITY.md).

## Documentation

- **Get going:** [install and uninstall](docs/install.md), [first-run sign-in](docs/first-run-sign-in.md), [connect an app](docs/connect.md), [FAQ](docs/faq.md)
- **Run it:** [configuration](docs/configuration.md), [configuration file](docs/declarative-config.md), [operations](docs/operations.md), [usage](docs/usage.md), [upgrades](docs/upgrade.md), [backup and restore](docs/backup.md)
- **Models:** [find and install models](docs/user-catalog.md), [licenses](docs/model-licenses.md), [why a model was refused](docs/model-refusals.md), [install failures](docs/install-failures.md), [memory reserve](docs/memory-reserve-guide.md), [GPU memory limit](docs/gpu-memory-limit.md), [speech marking](docs/speech-marking.md)
- **Build on it:** [API guide](docs/api.md), [API reference](docs/api-reference.md), [host and admission API](docs/host-api.md), [Vercel AI SDK](docs/ai-sdk.md), [coding agents](docs/coding-agents.md)
- **Security and privacy:** [authentication](docs/authentication.md), [where secrets live](docs/secrets.md), [privacy](docs/privacy.md)
- **When something goes wrong:** [troubleshooting](docs/troubleshooting.md), [getting help](SUPPORT.md)
- **Project:** [changelog](CHANGELOG.md), [versioning](docs/versioning.md), [roadmap](ROADMAP.md), [architecture](docs/architecture.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

Copyright (C) 2026 TimsExperiments. LocalBase is licensed under [AGPL-3.0-or-later](LICENSE). See also the [third-party notices](THIRD_PARTY_NOTICES.md) and [name and marks](TRADEMARKS.md).

FFmpeg, which LocalBase downloads on demand for video conversion, is GPL-licensed. It isn't included in LocalBase and runs as a separate program.
