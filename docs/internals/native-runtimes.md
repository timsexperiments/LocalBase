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

## The GPU a backend uses

On a computer with an NVIDIA GPU, a model is planned for one GPU (`plannedGpu` in `src/memory/specs.ts`), and `src/runtime/gpuPin.ts` holds its backend to it:

| Backend | On CUDA | On Vulkan |
| --- | --- | --- |
| llama-server, tts-server | `CUDA_VISIBLE_DEVICES` with the GPU's UUID | `--device` with the name `--list-devices` gives it, and the same in `MTMD_BACKEND_DEVICE` for the projector |
| sd-server, whisper-server | `CUDA_VISIBLE_DEVICES` | `--require-gpu-pci`, for a build that answers `--localbase-capabilities` with `localbase-sd-gpu-pci-v1` or `localbase-whisper-gpu-pci-v1`. The published ones do |
| CrispASR, a custom backend's own server | `CUDA_VISIBLE_DEVICES` | Nothing. With several GPUs, the log says so (`runtime.gpu-not-chosen`) |

`--list-devices` gives no PCI address, so two GPUs of the same model are told apart by their order, which the Vulkan loader takes from the PCI address. LocalBase then checks the address the backend reports as it loads, and stops it with `placement_mismatch` if it is another GPU.

None of this has run on a real NVIDIA GPU.

Release a runtime and update its pin before merging a change that depends on it.
