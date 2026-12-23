# Changelog

Notable changes to LocalBase are documented here. This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and uses [Semantic Versioning](https://semver.org/).

See the [versioning policy](docs/versioning.md) for what is stable before 1.0.

## [Unreleased]

## [0.2.0] - Unreleased

**Start with a new data directory.** 0.2.0 doesn't read data from 0.1.0. It refuses an old database and leaves it unchanged. Move `~/.local/share/local-base` aside, then set up again. See [upgrading](docs/upgrade.md#from-010).

### Added

- **Windows x64 preview:** an unsigned ZIP with CPU inference, a background task that starts at sign-in, and experimental, unverified NVIDIA support. See [installation](docs/install.md#windows-x64-preview).
- **A redesigned web interface:** Chat, Models, Running now, voices, Settings and Admin, and Studio pages for Image, Speech, Transcribe, Video, Decisions and Search.
- **Runs that survive leaving the page:** generation started in the web interface carries on, and the page picks it up when you return. Their output is kept in `<root>/runs/` in plain text for up to 30 minutes after they end.
- **First-run sign-in link:** `local-base access login-link`, for a browser on the same computer. See [first-run sign-in](docs/first-run-sign-in.md).
- **Stateless Responses API:** `POST /v1/responses` for text, JSON Schema output and function calls, with streaming.
- **`POST /v1/decisions`,** beside `POST /v1/systemone`, for decision models.
- **`local-base connect`** prints settings for other apps, including the [Vercel AI SDK](docs/ai-sdk.md), opencode and Codex CLI. See [connect an app](docs/connect.md).
- **Model imports** from Hugging Face, direct links and local files, with private download headers, automatic backend detection and a choice of backend on each computer.
- **Models by task:** `models recommend --task` and `models provision`. Previews with `models search --preview` and `models add --dry-run`. See [find and install models](docs/user-catalog.md).
- **Placement:** run each model automatically, on the GPU only, on the CPU only or split between them.
- **A choice of NVIDIA GPU:** on a computer with several, every model runs on the one its memory was planned for. Choose it with `CUDA_VISIBLE_DEVICES`. Not tried on real hardware. See [several NVIDIA GPUs](docs/platforms.md#several-nvidia-gpus).
- **An ordered list of default chat models,** from which LocalBase picks the first that fits.
- **Unload a model** from the web interface or with `POST /_localbase/models/{id}/unload`.
- **Usage totals:** hourly counts by key, model and route, kept on this computer. See [usage](docs/usage.md).
- **Backup and restore** of settings, keys and voices. See [backup](docs/backup.md).
- **Signed upgrades:** `local-base upgrade` verifies a signed release and keeps the previous executable for `upgrade rollback`. See [upgrades](docs/upgrade.md).
- **OpenTelemetry metrics** beside traces and logs, and Prometheus metrics at `GET /metrics`.
- **One readable trace for each request,** from the queue and model load to the tokens, with no file names, paths or addresses in it. See [telemetry](docs/operations.md#telemetry).
- **Host and admission API:** `GET /_localbase/host` and `GET /_localbase/models/{id}/admission`. See [host and admission API](docs/host-api.md).
- **A backend with nothing to run is not offered:** where LocalBase has no package for a built-in backend and you have no program for it, its rating says so.
- **CrispASR speech** on macOS and Windows, with `local-base speech marking on|off`. See [speech marking](docs/speech-marking.md).
- **Failed installs say why.** See [install failures](docs/install-failures.md).
- **Linux says what it needs:** a missing library or a system too old for a runtime is named with what to install, `doctor` checks for it, and `start` says when the service would stop at sign-out. See [what Linux needs](docs/install.md#what-linux-needs).
- **`--dry-run`** for `reset` and `uninstall`, and `models remove-weights` to free disk space.
- **Protection from locking yourself out:** an access change that would leave no administrator answers `409 would_lock_out_admins`.
- **Each image's seed** in `data[i].seed`, and `X-Localbase-Audio-Truncated` on speech that was cut.

### Changed

For API clients:

- `serve --no-auth` refuses a host that isn't loopback, and answers 403 to foreign `Host` values, proxy headers and foreign origins.
- A multipart body that can't be parsed returns 400 `validation_failed`, not 500 `gateway_error`.
- The wrong method on a JSON inference route returns 405 with `Allow`, not 400.
- A chat request with an empty `messages` list is refused.
- A chat request that names a web address for an image or other media is refused with `remote_media_not_allowed`. Send a `data:` URL.
- A model that can never fit answers 422 `model_too_large`, without `Retry-After`.
- Field names in admin requests, and in imported model and backend definitions, must match exactly, including case.
- A definition or policy file with anything after its JSON is refused.

For everyone:

- **`LOCALBASE_HOST`, `LOCALBASE_PORT` and `configure --host` and `--port` set the gateway's address.** They used to set the chat runtime's, which is now `LOCALBASE_LLM_HOST`, `LOCALBASE_LLM_PORT`, `configure --llm-host` and `--llm-port`. **Remove `LOCALBASE_HOST=0.0.0.0` from your environment unless you want other computers to reach the gateway.**
- In a `config apply` file, the chat runtime's address is `runtime.llmHost` and `runtime.llmPort`. In a `configure --config` file it is `llmHost` and `llmPort`, and the gateway's is `gatewayHost` and `gatewayPort`. The old names are refused.
- In `--json` output, `configuration.host` and `port` are the gateway's, and `llmHost` and `llmPort` the chat runtime's.
- Installing a model makes it usable at once, and the default of its type if the current default isn't installed.
- `models list` includes imported models and says where each model came from. In `--json` output each one is an object with `id`, `kind`, `source` and `complete`, not a string.
- An environment variable that isn't valid stops the command with an error that names it. Some were ignored before. See [environment variables](docs/configuration.md#environment-variables).
- The database and the data directory are private to your account.
- The smallest context size is 2,048 tokens.
- The planning minimum shown for a model is what LocalBase asks for before loading it, rounded up. FastWan showed 8 GB and needs 16 GB. On a computer whose GPU has its own memory, the GPU's part is shown beside it.
- `models install kokoro-82m-v1.0-q8` downloads the files CrispASR runs, from the command line and the web interface. It used to download an ONNX file that nothing could run, and then report the model as not installed. The catalog now describes those files and lists only the `af_heart` voice they include.
- `models recommend` suggests only models that a backend on this computer can run, and names the backend.
- A speech runtime stuck on an earlier request is stopped after 10 seconds, and the request answers 503 `backend_busy` with `Retry-After`. It used to wait two minutes.
- `start` and `restart` wait up to 10 seconds for the gateway to answer, and say where to look when it doesn't.
- `config apply` restarts a service that is running or installed, and never installs one unless you pass `--restart always`. With neither, it saves the change.
- Only a chat model can become the default chat model.
- The command line and the admin API make the same checks and changes, and neither can undo a setting the other is saving.

### Removed

- The speech-to-video model `wan2.2-s2v-14b-fp8`, which no supported computer could run.
- **GitHub sign-in.** Use OpenID Connect, Cloudflare Access or emailed links.

### Security

- In 0.1.0, people signed in through a browser may list models and run inference beyond the permissions you gave them. This is fixed. Until you upgrade, keep the 0.1.0 web interface private.
- Web pages open in your browser could call the model servers directly on their loopback ports. The chat, transcription and CrispASR servers now answer only the gateway. The image and video server on macOS and Linux, and the Qwen3 speech server, need new builds first. See [backend ports](docs/internals/threat-model.md#backend-ports).
- Model servers get only the environment variables they need. A [custom backend](docs/user-catalog.md#use-your-own-backend) that needs others must set them itself.
- Starting a run checks the key's permission and the limits on runs before it reads the request.
- Inviting back someone who was removed takes holding every permission they would get back.
- A web page can't block the local sign-in link, and requests without a credential can't fill the log.
- Pages of the web interface are never stored by the browser or a proxy.
- **The install script checks the release signature** where OpenSSL 3 or newer is installed, says so when it can't, and downloads only over HTTPS. See [the release signature](docs/install.md#the-release-signature).
- An import refuses a redirect to anything but a web address, and a model file whose header is oversized or contradicts itself.

### Known limits

- **Linux isn't qualified for everyday use.** Its transcription, image and Qwen3 speech runtimes need glibc 2.38, so they don't run on Debian 12 or Ubuntu 22.04. They also need a Vulkan driver, because they have no CPU version. Mesa's driver works without a GPU, slowly. See [what Linux needs](docs/install.md#what-linux-needs).
- **Windows hasn't been tried on a real computer,** only started on GitHub's machines, without a model. The executable has no publisher signature, so Windows may warn or block it.
- Intel Macs and Linux on ARM64 have no model runtimes.
- Real NVIDIA hardware is untested.
- Memory defaults haven't been checked on a Mac with 8 or 16 GB. The smallest chat model may be refused on 16 GB.
- Real phones and microphones are untested, and video hasn't had a real run through the web page.
- Upgrades have been rehearsed only with test keys, and not with a real Linux or Windows service. An upgrade between two signed public releases needs a second release.

## [0.1.0] - 2026-10-12

### Added

- Bun CLI and web interface for an OpenAI-compatible local AI gateway.
- Managed local runtimes for chat, embeddings, speech, image generation, and video, with model management and process supervision.
- SQLite-backed configuration, API keys, and gateway access controls.
- OpenAI-compatible image edits and experimental TI2V image-to-video inputs.
- Experimental, opt-in Wan S2V speech-to-video catalog profile.
- Image edits structurally validate PNG and JPEG inputs, bound PNG decompression, and limit dimensions to 2048 pixels per side and 4.2 megapixels. WebP inputs are not accepted because the pinned backend decoder does not support them. Output sizes are limited to 256, 512, or 1024 square.
- Open source governance, security, and contribution documentation.
