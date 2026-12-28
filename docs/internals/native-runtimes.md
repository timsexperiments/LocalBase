# Native runtime builds

LocalBase builds some runtimes itself: whisper-server, sd-server and tts-server, in CI, from pinned sources checked by checksum. The scripts are in `scripts/runtimes/`, and each has its own release workflow. llama.cpp, CrispASR and FFmpeg come from other projects' releases. Users never compile anything.

The versions LocalBase downloads are pinned in `assets/runtime/` and `src/windows/runtimes.json`. Every platform uses the same llama.cpp build. After moving it, run `bun scripts/llama-architectures.ts` to update the model types LocalBase starts automatically, and load the ones `llama.cpp-metal.json` lists as supported.

## Patches

| Patch | Applied to | What it does |
| --- | --- | --- |
| `require-gpu-pci.patch` | whisper-server and sd-server, on Linux | Adds `--require-gpu-pci DDDD:BB:DD.F`. The runtime starts only if exactly one discrete Vulkan GPU has that address, and never falls back to the CPU |
| `precompiled-metal-library.patch` | whisper-server and sd-server, on macOS | Embeds a compiled Metal library, so shaders aren't compiled at startup. Devices it doesn't suit, and any run with `GGML_METAL_PRECOMPILED_DISABLE=1`, compile them as before |
| `inline-wav-audio.patch` | sd-server | Takes speech for speech-to-video in the request |
| `require-key.patch` | whisper-server and sd-server, each with its own | Answers only requests with the bearer key in `LOCALBASE_BACKEND_KEY`, when it is set. tts-server's own source does the same. Not in `whisper-v0.0.2`, `sd-server-v0.0.2` or `tts-server-v0.0.1` |

## Linux builds

The Linux builds run in the containers of `scripts/runtimes/linux/Dockerfile`, pinned by digest. They compile on Ubuntu 22.04, so they start on any system with glibc 2.34 and GCC 12's libstdc++, which is what the pinned llama.cpp needs too. Each build script fails if its program needs anything newer, or a library that isn't on its list (`scripts/runtimes/lib/linux-floor.ts`).

| Runtime | Published for Linux on | Libraries beyond libc and libstdc++ |
| --- | --- | --- |
| whisper-server | x86-64, ARM64 | `libgomp`. It loads `libvulkan` if it is there, and otherwise runs on the CPU |
| sd-server | x86-64 | `libgomp`, `libvulkan` |
| tts-server | x86-64 | `libvulkan` |

The x86-64 builds need a CPU with AVX2.

With Docker, any of them can be built and tried on another computer. On a Mac, set `LINUX_BUN` to a Linux Bun.

```sh
scripts/runtimes/linux/run.sh build bun run scripts/runtimes/build-whisper.ts
scripts/runtimes/linux/run.sh debian bun run scripts/runtimes/smoke-server.ts whisper-server build-whisper/whisper-server
```

`smoke-server.ts` starts a built server and checks that it refuses a request without its key. whisper-server also transcribes a recording. The release workflows run it on what they built: on Debian 12 and Ubuntu 22.04, and on macOS. sd-server and tts-server get a model with real headers and empty weights, so this doesn't show that they generate anything.

## The GPU a backend uses

On a computer with an NVIDIA GPU, a model is planned for one GPU (`plannedGpu` in `src/memory/specs.ts`), and `src/runtime/gpuPin.ts` holds its backend to it:

| Backend | On CUDA | On Vulkan |
| --- | --- | --- |
| llama-server, tts-server | `CUDA_VISIBLE_DEVICES` with the GPU's UUID | `--device` with the name `--list-devices` gives it, and the same in `MTMD_BACKEND_DEVICE` for the projector |
| sd-server, whisper-server | `CUDA_VISIBLE_DEVICES` | `--require-gpu-pci`, for a build that answers `--localbase-capabilities` with `localbase-sd-gpu-pci-v1` or `localbase-whisper-gpu-pci-v1`. The published ones do |
| CrispASR, a custom backend's own server | `CUDA_VISIBLE_DEVICES` | Nothing. With several GPUs, the log says so (`runtime.gpu-not-chosen`) |

`--list-devices` gives no PCI address, so two GPUs of the same model are told apart by their order, which the Vulkan loader takes from the PCI address. LocalBase then checks the address the backend reports as it loads, and stops it with `placement_mismatch` if it is another GPU.

None of this has run on a real NVIDIA GPU.

## Release a runtime

A change that needs a new runtime can merge first if its backend definition has `runtime.since`, the first release that can run it. Until the pin reaches that release, LocalBase doesn't offer the backend.

Each release workflow runs from `main`, takes the new tag as `runtime_tag`, and never replaces a release. Signing the macOS build uses the protected `release` environment, so it waits for approval. The workflow then pushes a branch that moves the pin in `assets/runtime/managed-runtime-manifest.json`, and its summary links to the pull request to open. Merge that one before starting the next workflow, because they all change the same file.

### Next: Linux on older systems, and transcription without a GPU

1. Open the pull request. Its runs of the three release workflows build and test every platform, and publish nothing. Merge it once they pass.
2. Run **Release Whisper Runtime** with `whisper-v0.0.3`, and merge its pull request.
3. Run **Build sd-server Runtime** with `sd-server-v0.0.3`, and merge its pull request.
4. Run **Build tts-server Runtime** with `tts-server-v0.0.2`, and merge its pull request.
5. Check that `gh api repos/timsexperiments/LocalBase/releases/latest -q .tag_name` still prints the app's tag.

The whisper pin turns on `whisper.cpp-cpu` for Linux, on x86-64 and ARM64. No code changes. These say what the old pins do, so change them in one more pull request:

| File | Change |
| --- | --- |
| `docs/install.md`, what Linux needs | Transcription needs only `libgomp`. A Vulkan driver makes it faster. Everything runs from glibc 2.34. ARM64 has transcription |
| `docs/platforms.md`, `README.md` | whisper.cpp runs on Linux with Vulkan or the CPU, and on ARM64 |
| `docs/internals/threat-model.md` | whisper-server, sd-server and tts-server require the key on macOS and Linux |
| `docs/internals/native-runtimes.md` | The releases without `require-key.patch`, and this section |
| `test/platform/linux-check.ts` | Every distribution transcribes, with no Vulkan driver, and `--models` can transcribe on ARM64 |
| `CHANGELOG.md` | Transcription on Linux without a GPU, and images and speech on Debian 12 and Ubuntu 22.04 |

Then run `bun test/platform/linux-check.ts --arch x64 --models`.

Keep whisper-server's secret path. The Windows build comes from upstream and has no key.
