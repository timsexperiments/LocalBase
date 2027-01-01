# Native runtime builds

LocalBase builds some runtimes itself: whisper-server, sd-server and tts-server, in CI, from pinned sources checked by checksum. The scripts are in `scripts/runtimes/`, and each has its own release workflow. llama.cpp, CrispASR and FFmpeg come from other projects' releases. Users never compile anything.

The versions LocalBase downloads are pinned in `assets/runtime/` and `src/windows/runtimes.json`. Every platform uses the same llama.cpp build. After moving it, run `bun scripts/llama-architectures.ts` to update the model types LocalBase starts automatically, and load the ones `llama.cpp-metal.json` lists as supported.

## Patches

| Patch | Applied to | What it does |
| --- | --- | --- |
| `require-gpu-pci.patch` | whisper-server and sd-server, on Linux | Adds `--require-gpu-pci DDDD:BB:DD.F`. The runtime starts only if exactly one discrete Vulkan GPU has that address, and never falls back to the CPU |
| `precompiled-metal-library.patch` | whisper-server and sd-server, on macOS | Embeds a compiled Metal library, so shaders aren't compiled at startup. Devices it doesn't suit, and any run with `GGML_METAL_PRECOMPILED_DISABLE=1`, compile them as before |
| `inline-wav-audio.patch` | sd-server | Takes speech for speech-to-video in the request |
| `require-key.patch` | whisper-server and sd-server, each with its own | Answers only requests with the bearer key in `LOCALBASE_BACKEND_KEY`, when it is set. tts-server's own source does the same. |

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

When `--list-devices` doesn't show the planned GPU, NVIDIA's Vulkan driver is missing. `src/runtime/hostPlacement.ts` then plans models for llama-server on the CPU, as on a computer without a GPU, starts it with `--device none` so that it takes no other GPU, and asks again after a minute. A model that is loaded stays on the CPU. whisper-server is asked for the GPU before each start, and gets `--no-gpu` when it can't find it. The other backends refuse to load.

On Vulkan this has run on one computer with one NVIDIA GPU, and not with two of the same model. On CUDA it has run on none.

## Card memory on NVIDIA and Linux

ggml prefers card memory that the processor can write to directly. Our llama.cpp build does so only with a large BAR1 window (resizable BAR), the other engines without that check. On an RTX 4070 SUPER with driver 615.78.08, the driver refused some of those mappings when sd-server loaded a model, and wrote hundreds of kernel log lines with `NV_ERR_NO_MEMORY`. The pictures were still right. Others have reported similar lines before a lockup, for example in [open-gpu-kernel-modules#1396](https://github.com/NVIDIA/open-gpu-kernel-modules/issues/1396).

`src/runtime/gpuPin.ts` therefore sets `GGML_VK_DISABLE_HOST_VISIBLE_VIDMEM=1` for every Vulkan backend on Linux when `nvidia-smi` lists a GPU, also when `CUDA_VISIBLE_DEVICES` names none, because Vulkan ignores that. It asks ggml not to use such memory but to upload through a buffer in system memory. Memory that the processor can also see may still be chosen. Tried once on that card, with the variable set by hand: one 256x256 picture of one step, and no driver line during it or in the hour after. Earlier runs without it wrote 822 lines at the first picture. **Why the log stayed quiet is unknown:** BAR1 use still rose with card memory, to 7,077 MiB against 7,074 MiB. LocalBase setting the variable itself hasn't run on a card yet, and nobody has measured the speed.

- **Your own value wins.** Put it before `local-base serve`. For a service, put it before any command that starts or restarts the service, such as `start`, `restart`, `upgrade`, `upgrade rollback`, `config apply` or a model setup. The service loses the value when one of them runs without it, so set it in your shell's profile if you want it to stay. ggml takes any value as on, even `0`, so for `0` LocalBase starts the backend without the variable. An empty value does the same with `serve`, but a service never gets it.
- **Several makes of GPU:** it applies to the backend's whole process, not to one card. That is harmless where the backend is held to the NVIDIA GPU. One that can't be held to it, such as CrispASR, may upload more slowly to an AMD or Intel card.
- **Without `nvidia-smi`,** LocalBase doesn't know about the card and sets nothing.

## Release a runtime

A change that needs a new runtime can merge first if its backend definition has `runtime.since`, the first release that can run it. Until the pin reaches that release, LocalBase doesn't offer the backend.

Each release workflow runs from `main`, takes the new tag as `runtime_tag`, and never replaces a release. Signing the macOS build uses the protected `release` environment, so it waits for approval. The workflow then pushes a branch that moves the pin in `assets/runtime/managed-runtime-manifest.json`, and its summary links to the pull request to open. Merge that one before starting the next workflow, because they all change the same file.

Afterwards, check that `gh api repos/timsexperiments/LocalBase/releases/latest -q .tag_name` still prints the app's tag, and run `bun test/platform/linux-check.ts --arch x64 --models`.

Keep whisper-server's secret path. The Windows build comes from upstream and has no key.
