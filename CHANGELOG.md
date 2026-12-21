# Changelog

Notable changes to LocalBase are documented here. This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and uses [Semantic Versioning](https://semver.org/).

See the [versioning policy](docs/versioning.md) for what is stable before 1.0.

## [Unreleased]

## [0.2.0] - Unreleased

LocalBase's default build is rewritten in Go; the Effect build is a preview and the only Windows build. The Go build is one static binary with the UI built in, and it takes over an existing 0.1 data directory in place. Rolling back to 0.1.0 is a binary swap; see [upgrade and rollback](docs/upgrade.md).

### Added

- **Effect and Bun preview** with an unsigned native Windows x64 ZIP, per-user startup, CPU inference and experimental, unverified CUDA. Go remains the default; macOS and Linux users can select the alternative build with `LOCALBASE_VARIANT=effect`. See [installation](docs/install.md).
- **First-run sign-in link:** `local-base access login-link`, for a browser on the same computer only. See [first-run sign-in](docs/first-run-sign-in.md).
- **Failed installs say why:** `error.reason`. See [install failures](docs/install-failures.md).
- **Host and admission API:** `GET /_localbase/host` and `GET /_localbase/models/{id}/admission`.

- **Studio pages:** Image, Speech, Transcribe, Video and Decisions, in a redesigned web interface with Chat, Models, Running now, voices, Settings and Admin.
- **Detached runs:** generation in the web interface carries on when you leave the page, and the page re-attaches when you return. Checkpoints in `<root>/runs/` hold model output in plaintext for up to 30 minutes after a run ends.
- **Placement:** run each model automatically, GPU only, CPU only or with custom layers. NVIDIA support is tested with synthetic fixtures only.
- **Model imports:** from Hugging Face, direct URLs and local files, with private download headers, automatic backend detection and a per-device override.
- **Fit-aware default chat model:** an ordered list of defaults, from which LocalBase picks the first that fits.
- **Explicit unload:** `POST /_localbase/models/{id}/unload`.
- **Admin lockout protection** in the API: `409 would_lock_out_admins`.
- **Speech:** CrispASR on macOS ARM64, with `local-base speech marking on|off`. See [speech marking](docs/speech-marking.md).
- **Image API:** `data[i].seed` echoes each image's seed. Long speech that gets cut is flagged by `X-Localbase-Audio-Truncated`.
- **Verified upgrades.** Go and Effect release builds trust the Ed25519 public key `localbase-release-1`. The updater verifies `checksums.txt.sig` before accepting an archive and preserves the previous executable for rollback. Older builds without the key require a manual update. See [the upgrade command](docs/upgrade-command.md).
- **Release tooling.** The release workflow stages separate Go and Effect archives, software bills of materials, build attestations and matching source. A maintainer reviews and signs the final checksum list before publishing the draft.
- **Effect gateway clients:** OpenAI-style decisions alongside Jev/SystemOne, base64 embeddings and structured Responses output. The [AI SDK guide](effect/AI-SDK.md) covers the supported clients, video adapter and task-specific settings.
- **Configuration defaults:** both builds can preview hardware defaults with `config show --defaults`.
- **Effect task planning and cleanup:** `models recommend --task`, `models provision` with a preview before `--apply`, weight cleanup, and `--dry-run` previews for reset and uninstall. See the [Effect guide](effect/README.md).
- **Effect Hugging Face previews:** `models search --preview` shows file choices and fit estimates. `models add --dry-run` shows pinned files, capabilities and estimated memory fit without adding anything. `--expect-revision <commit>` stops if the Hub commit changed since the preview.
- **Stateless Responses subset in the Effect gateway:** `POST /v1/responses` for text, JSON Schema output and client-executed function calls, with streaming. Stored conversations, previous response IDs, hosted tools and multimodal input are unsupported.
- **Codex CLI preview:** `local-base connect codex` writes a configuration for a separate `CODEX_HOME`, tested only with Codex CLI 0.179.0 and local text and function tools. See the [coding agent checks](effect/docs/coding-agents.md).

### Changed

- **For contributors: the Go code is at the repository's top.** There's no more `cd go`: the module, `cmd/`, `internal/`, `test/`, `tools/` and `scripts/` sit at the root, and the module path is `github.com/timsexperiments/LocalBase`. `go install` needs a tag that contains the Go module, so `github.com/timsexperiments/LocalBase/cmd/localbase@latest` fails while v0.1.0 is the newest tag. A clone always builds with `go build ./cmd/localbase`. The developer docs moved with it: `go/docs/` is now `docs/internals/`, and `go/DESIGN.md` is `docs/DESIGN.md`. Old GitHub links into `go/…` no longer resolve.

These differ from 0.1.0 for API clients:

- `serve --no-auth` refuses a non-loopback host, and answers 403 to foreign `Host` values, proxy headers and foreign origins.
- The database is created 0600, and `serve` tightens older data directories.
- An unparseable multipart body returns 400 `validation_failed`, not 500 `gateway_error`.
- The wrong method on a JSON inference route returns 405 with `Allow`, not 400.
- A chat request with an empty `messages` list is refused.
- Only a chat model becomes the active chat model; a decision or embedding model no longer does.
- A request after a permanent model start failure, a request cut off by a memory emergency and an input over the backend's batch size each have revised responses. See [the design notes](docs/DESIGN.md), §13.6.

### Removed

- New GitHub sign-in registrations. Use OIDC, Cloudflare Access or magic links. Existing GitHub registrations can only be listed and removed.

### Fixed

- **`scripts/build.sh` with an output in a directory that didn't exist** wrote the binary to `/local-base` instead of failing. It happened with DEVELOPMENT's `scripts/build.sh dist/local-base` on a fresh clone. It now creates the directory, and stops if it can't.
- **Diagnostics bundle on Linux and Intel Macs:** each model's memory verdict and `systemMemoryGb` now use this computer's memory, as `models list` and `models show` do. They were `0` and "won't fit" for every model.

### Security

- The legacy 0.1.0 browser interface could let signed-in users list models and run inference beyond their policy grants. Keep that interface private and restrict sign-in at your identity provider until you upgrade. Review the [rollback precautions](docs/upgrade.md#rolling-back-to-the-typescript-010-binary) before returning to 0.1.0.

### Known limits

- Not qualified on real NVIDIA hardware on Linux or Windows, and Linux isn't qualified as an end-user install.
- Low-memory behavior and reserve defaults haven't been checked on an 8 or 16 GB Mac.
- Not checked on real phones or with a real microphone, and video hasn't had a real run through the web page.
- Windows x64 is an Effect preview. It has no Authenticode signature. Windows may warn or block execution even when the archive checksum is valid.
- The first signed release establishes trust for future upgrades. Upgrades were rehearsed only with test keys; a production upgrade between two signed public releases still needs verification.

## [0.1.0] - 2026-10-12

### Added

- Bun CLI and web interface for an OpenAI-compatible local AI gateway.
- Managed local runtimes for chat, embeddings, speech, image generation, and video, with model management and process supervision.
- SQLite-backed configuration, API keys, and gateway access controls.
- OpenAI-compatible image edits and experimental TI2V image-to-video inputs.
- Experimental, opt-in Wan S2V speech-to-video catalog profile.
- Image edits structurally validate PNG and JPEG inputs, bound PNG decompression, and limit dimensions to 2048 pixels per side and 4.2 megapixels. WebP inputs are not accepted because the pinned backend decoder does not support them. Output sizes are limited to 256, 512, or 1024 square.
- Open source governance, security, and contribution documentation.
