# Configuration

Change settings in one of three ways:

- the Settings page in the web interface;
- `local-base configure`, for one or more settings at a time, such as `local-base configure --parallel 2`;
- `local-base config apply --file local-base.toml`, for a [configuration file](declarative-config.md).

`local-base configure --help` lists every setting it takes. It never asks questions. The first time, it also creates an API key, unless you add `--no-create-key`. `local-base doctor` shows what is in effect.

A flag on `serve` or an environment variable overrides a saved setting for that process, and isn't saved.

## Data directory

LocalBase keeps everything in one directory: `~/.local/share/local-base`, or `%LOCALAPPDATA%\LocalBase\data` on Windows. `--root` chooses another, and so does `LOCALBASE_ROOT`. Each directory has its own settings, keys and service.

| Path | Contents |
| --- | --- |
| `local-base.db` | Settings, API keys, people and roles, imported models, usage totals |
| `models/` | Model files |
| `bin/runtimes/` | Downloaded runtimes, pinned by checksum |
| `catalog.d/`, `backends.d/` | Your own catalog entries and backends |
| `voices/` | Custom voice recordings |
| `logs/` | Redacted logs, and the audit log |
| `runs/` | Output of runs from the web interface, kept for a short time in plain text |
| `ui-access.json`, `email-delivery.json` | Browser sign-in and SMTP settings, with their secrets |
| `credentials/` | Headers for private downloads |
| `cache/` | The catalog feed and Hugging Face answers |

## Addresses and ports

| Service | Default port | Save it with | For one `serve` |
| --- | --- | --- | --- |
| Gateway | 2273 | `[gateway]` in a [configuration file](declarative-config.md) | `--host`, `--port` |
| Chat runtime | 18000 | `configure --port` | `--llm-port` |
| Transcription runtime | 18080 | `configure --stt-port` | `--stt-port` |
| Image runtime | 8090 | | `--image-port` |
| Video runtime | 8091 | | `--video-port` |
| Speech runtime | 8092 | | `--tts-port` |

**`configure --port` changes the chat runtime's port, not the gateway's.**

To run a second gateway on one computer, give it its own `--root` and `--port`, and `--runtime-port-base <port>`, which takes five ports in a row for the runtimes. A gateway refuses to start a runtime on a port something else holds.

Runtimes have no authentication, so they listen only on this computer.

## Environment variables

| Variable | Meaning |
| --- | --- |
| `LOCALBASE_ROOT` | Data directory |
| `LOCALBASE_API_KEY` | **A key with every permission, which the gateway accepts.** Read when it starts. Leave it unset unless you mean that, and use `local-base keys` for keys with limits |
| `LOCALBASE_HOST`, `LOCALBASE_PORT` | Address of the chat runtime, not of the gateway |
| `LOCALBASE_STT_HOST`, `LOCALBASE_STT_PORT` | Address of the transcription runtime |
| `LOCALBASE_CTX_SIZE` | Chat context limit, 2048 or more |
| `LOCALBASE_DEFAULT_MAX_TOKENS` | Tokens to generate when a request doesn't say. Default 4096 |
| `LOCALBASE_COMPUTER_NAME` | Name to show for this computer |
| `LOCALBASE_CATALOG_FEED_URL` | Catalog feed address, or `off` |
| `LOCALBASE_GPU_WORKING_SET_GB` | [GPU memory limit](gpu-memory-limit.md) on Apple Silicon |
| `LOCALBASE_DOWNLOAD_CA_FILE` | Extra certificates to trust for downloads |
| `LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS` | How long a download may stall |
| `LOCALBASE_LLAMA_SERVER`, `LOCALBASE_WHISPER_SERVER`, `LOCALBASE_SD_SERVER`, `LOCALBASE_TTS_SERVER`, `LOCALBASE_CRISPASR`, `LOCALBASE_FFMPEG` | Your own executable in place of the managed one |
| `HF_TOKEN`, `HF_ENDPOINT` | Hugging Face token and address |
| `OTEL_EXPORTER_OTLP_*`, `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG` | Standard OpenTelemetry settings. See [telemetry](operations.md#telemetry) |

The service doesn't read your shell's environment. `start` and `restart` pass on only the `OTEL_*` variables, so save other settings instead.
