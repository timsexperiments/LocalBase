# Native runtime builds

LocalBase builds some runtimes itself: whisper-server, sd-server, tts-server and kokoro-tts, in CI, from pinned sources checked by checksum. The scripts are in `scripts/runtimes/`, and each has its own release workflow. llama.cpp, CrispASR and FFmpeg come from other projects' releases. Users never compile anything.

The versions LocalBase downloads are pinned in `assets/runtime/` and `src/windows/runtimes.json`.

## Patches

| Patch | Applied to | What it does |
| --- | --- | --- |
| `require-gpu-pci.patch` | whisper-server and sd-server, on Linux | Adds `--require-gpu-pci DDDD:BB:DD.F`. The runtime starts only if exactly one discrete Vulkan GPU has that address, and never falls back to the CPU |
| `precompiled-metal-library.patch` | whisper-server and sd-server, on macOS | Embeds a compiled Metal library, so shaders aren't compiled at startup. Devices it doesn't suit, and any run with `GGML_METAL_PRECOMPILED_DISABLE=1`, compile them as before |
| `inline-wav-audio.patch` | sd-server | Takes speech for speech-to-video in the request |
| `require-key.patch` | sd-server | Answers only requests with the bearer key in `LOCALBASE_BACKEND_KEY`, when it is set. tts-server's own source does the same. Not in `sd-server-v0.0.2` or `tts-server-v0.0.1` |

On Linux, LocalBase refuses an sd-server that doesn't answer `--localbase-capabilities` with `localbase-sd-gpu-pci-v1`. It doesn't pass `--require-gpu-pci` to either runtime yet, so on a computer with several GPUs it doesn't control which one they use.

Release a runtime and update its pin before merging a change that depends on it.
