# LocalBase

LocalBase runs AI models on your own computer and serves them through one OpenAI-compatible API, with a web interface on top. Chat, embeddings, speech, transcription, images and video sit behind one address, so the apps and SDKs you already use can point at it.

It is a single executable for macOS, Linux and Windows. It downloads the models and runtimes you ask for, and checks that each model fits in memory before loading it. Your prompts and outputs stay on your computer, and there is no telemetry by default.

| Chat | Get models |
| --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/chat-dark.png"><img src="docs/images/chat.png" alt="An answer in Chat that read an attached file and searched the web, with its sources"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/get-models-dark.png"><img src="docs/images/get-models.png" alt="The catalog, with what each model needs and whether it fits"></picture> |

> LocalBase 0.0.1 isn't released yet. Until it is, [build from source](#build-from-source).

## Quickstart

**A Mac with Apple Silicon is the tested path.** On Linux, check [what it needs](docs/install.md#what-linux-needs) first. On Windows, follow the [Windows x64 preview](docs/install.md#windows-x64-preview) instead of step 1.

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
| macOS, Apple Silicon | **First-class.** Every type of model has a runtime |
| Linux x86-64 | Not qualified for everyday use. Chat and transcription run on Vulkan or the CPU. Images and Qwen3 speech need Vulkan. No video |
| Windows x64 | **Preview**, unsigned, and not yet tried on a real computer. Chat, embeddings, transcription, images and Kokoro speech on the CPU. NVIDIA and video are experimental |
| Linux ARM64 | The gateway runs, but LocalBase has a model runtime only for transcription |
| macOS Intel | The gateway runs, but LocalBase has no model runtimes for it |

[What runs where](docs/platforms.md) says what has actually been run, and what nobody has tried yet, such as most graphics cards.

**Memory** decides what you can run. LocalBase keeps memory free for the system: at least 8 GiB, or about 2.7 GiB for a smaller load on a Mac with up to 48 GB.

| Apple Silicon Mac | What it can run today |
| --- | --- |
| **8 GB** | The small transcription models. A chat model needs 6.5 GiB free, which such a Mac rarely has |
| **16 GB** | A small chat model with less context, embeddings, transcription, speech or fast pictures. Not all at once |
| **24 GB** | All of that, the small chat model at full size, and larger picture models. Video needs nearly 19 GiB free |

The 8 and 16 GB figures are calculated, and chat and transcription were tried on a virtual Mac, not a real one. `local-base models catalog --fits` lists what can load on yours, and [What runs where](docs/platforms.md#macs-with-8-16-or-24-gb) has the details. See [the memory reserve](docs/memory-reserve-guide.md).

## Features

- **OpenAI-compatible API:** chat completions, stateless Responses, embeddings, transcription, translation, speech, images and video. See the [API guide](docs/api.md).
- **Web interface:** chat, a model library, and Studio pages for images, video, speech, transcription, decisions and search. Generation carries on when you leave the page.
- **Memory-safe loading:** a model that doesn't fit is refused, with the reason, and idle models are stopped first when memory runs short.
- **Models:** a small tested catalog, plus [imports](docs/user-catalog.md) from Hugging Face, links and local files. One model of each type runs at a time.
- **Coding agents and apps:** `local-base connect` prints settings for opencode, Codex CLI, the Vercel AI SDK and [others](docs/connect.md).
- **Decisions:** `POST /v1/decisions` answers structured questions with choices, scores and probabilities.
- **Operations:** signed [upgrades](docs/upgrade.md) with rollback, [backups](docs/backup.md), a [configuration file](docs/declarative-config.md), and optional [OpenTelemetry and Prometheus](docs/operations.md#telemetry).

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
