# What runs where

This page says what has actually been run, and on what. "Not run" doesn't mean it fails, only that nobody has checked.

| Platform | Chat | Images | Speech | Transcription | Video |
| --- | --- | --- | --- | --- | --- |
| **macOS, Apple Silicon** | Works | Works | Works | Works | Experimental |
| **Linux x86-64, with a GPU** | [Ran on one NVIDIA GPU](#linux-with-an-nvidia-gpu) | Ran on one NVIDIA GPU | Ran on one NVIDIA GPU | Ran on one NVIDIA GPU | Not supported |
| **Linux x86-64, no GPU** | Works slowly, with a lowered memory reserve | Needs a Vulkan driver, not run | Needs a Vulkan driver, not run | Works on the CPU | Not supported |
| **Windows x64** ([preview](install.md#windows-x64-preview)) | CPU, not run | CPU, not run | Kokoro, imported, not run | CPU, not run | Needs NVIDIA, not run |
| **Linux ARM64** | No runtime | No runtime | No runtime | Works on the CPU | Not supported |
| **macOS Intel** | No runtime | No runtime | No runtime | No runtime | Not supported |

"No runtime" means the gateway, the web interface and the CLI run, but LocalBase packages nothing to run such a model with. Those requests answer `409 backend_not_selected`. You can set `LOCALBASE_LLAMA_SERVER`, put `llama-server` on your `PATH`, or add your own backend with `local-base backends add`. Nobody has tried that there.

**These results came from development builds of 0.0.1, some of them older than the current code,** on a Mac with an M4 Max and 64 GB, a Linux computer with an NVIDIA GPU, and GitHub's Linux and Intel Mac machines. The released archives still have to be checked. See the [release checklist](release-checklist.md).

**On Windows,** GitHub's machines build LocalBase, start the gateway, open its sign-in page and restart it. No model has a recorded run there, and nobody has tried it on a real computer.

## Runtimes LocalBase can download

| Runtime | For | macOS, Apple Silicon | Linux x86-64 | Windows x64 |
| --- | --- | --- | --- | --- |
| llama.cpp | Chat, embeddings, decisions | Metal, CPU | Vulkan, CPU | CPU, CUDA |
| whisper.cpp | Transcription | Metal | Vulkan, CPU | CPU |
| stable-diffusion.cpp | Images, video | Metal | Vulkan, images only | CPU, CUDA |
| tts-server | Speech | Metal | Vulkan | |
| CrispASR | Speech | Metal, CPU | | CPU, Kokoro only |

On Linux ARM64 it can download only whisper.cpp, for the CPU.

`local-base models backend <id>` says which of these can run a model on your computer, and why not.

## Several NVIDIA GPUs

LocalBase uses one GPU, the first that `nvidia-smi` lists, for every model. To use another, set `CUDA_VISIBLE_DEVICES` to its number in `nvidia-smi` or its UUID where the gateway starts. `local-base doctor` says which one it uses. Choosing between several has been tested only with stand-in programs, not on real hardware.

## Macs with 8, 16 or 24 GB

**These figures are calculated.** They follow from the default memory reserve and the GPU limit that LocalBase assumes, two thirds of memory. A figure is the free memory that the smallest load needs, with nothing else loaded.

| Model | 8 GB | 16 GB | 24 GB |
| --- | --- | --- | --- |
| Whisper Base | 3.4 GiB | 3.4 GiB | 3.4 GiB |
| Whisper Large V3 Turbo, compact | 4.1 GiB | 4.1 GiB | 4.1 GiB |
| Qwen3.5 4B | 6.5 GiB, unlikely to be free | 6.7 GiB with 16,384 tokens of context, 12.3 GiB with 32,768 | The same, or 14.1 GiB with the full 131,072 |
| Qwen3-TTS | 6.8 GiB, unlikely to be free | 6.8 GiB | 6.8 GiB |
| DreamShaper 8 LCM | 7.9 GiB, unlikely to be free | 7.9 GiB | 7.9 GiB |
| Clef Flash | Never | 12.1 GiB | 12.1 GiB |
| FLUX.2 klein 4B | Never | Never | 14.7 GiB |
| Z-Image Turbo | Never | Never | 15.8 GiB |
| Juggernaut XL v9 | Never | Never | 17.6 GiB |
| FastWan2.2 video | Never | Never | 18.7 GiB |
| Qwen3.6 35B, Qwen3.8 27B, Clef | Never | Never | Never |

"Never" means that LocalBase always refuses it: it is past the GPU limit, or past the memory that is left for models. Once the llama.cpp runtime is installed, LocalBase uses the GPU limit that the Mac itself reports. If that is higher, FLUX.2 klein may load on 16 GB with nearly all memory free.

**Tried on a virtual Mac, not a real one,** with everyday apps open:

- **8 GB:** 3.4 GiB was free. Qwen3.5 4B was refused 3 of 3 times, and Whisper Base loaded 1 of 3.
- **16 GB:** 8.7 GiB was free soon after a start, but the chats began with 10 to 13. Qwen3.5 4B and Whisper Base loaded 3 of 3 times, and Qwen3.5 4B had 16,384 tokens of context.

Its GPU was virtual, and most chats ran on the CPU. There are no results for pictures. See [the measurements](internals/memory-reserve.md#what-a-virtual-mac-showed).

## Linux with an NVIDIA GPU

One computer, with an RTX 4070 SUPER of 12 GB, an Intel GPU beside it and NVIDIA's Vulkan driver, tried a few requests of each kind, on the NVIDIA GPU unless noted:

- **Qwen3.5 4B, Qwen3 Embedding 0.6B, DreamShaper 8 LCM and Whisper Base** answered. Nobody has tried models that only partly fit, or long use.
- **Qwen3 speech** answered 18 requests, with cloned voices, two at once and stops midway. This was a build from the same source as the one LocalBase downloads, `tts-server-v0.0.3`. That one hasn't run on an NVIDIA GPU itself.
- **Qwen3 speech on the Intel GPU alone** answered 18 requests with an earlier build, but slowly: 14 seconds of sound took 37 seconds. It used 4.6 GiB, about 0.5 GiB more than planned.
- **With NVIDIA's Vulkan driver hidden,** chat, a question about a picture, embeddings and transcription ran on the CPU, and no part of a model went onto the Intel GPU.

## Linux without a GPU

One test machine had 16 GB of memory and no GPU:

- **With the default memory reserve,** the smallest chat model was refused. It needed 7.7 GiB, and 6.5 GiB was free after keeping 8 GiB for the system.
- **With the reserve lowered to 5% and at least 1 GiB,** it answered at about 7 tokens a second. A short reply took 28 to 73 seconds, mostly reasoning. Nobody has judged whether that setting is safe on a computer in daily use.

## Linux in containers

`test/platform/linux-check.ts` installs LocalBase in containers with systemd, and takes it through first run, the service, a crash, a reboot, an upgrade, a rollback and an uninstall.

- **ARM64:** all of it passed on Ubuntu 24.04, Debian 12 and Fedora 43.
- **x86-64, emulated on a Mac:** all of it passed on Debian 12. On Ubuntu and Fedora everything but the service did, because their systemd doesn't start under that emulation.
- **Models, on emulated x86-64:** llama-server answered an embedding request on Ubuntu, Debian and Fedora. See [what Linux needs](install.md#what-linux-needs).
- **whisper-server by itself, on GitHub's x86-64 and ARM64 machines:** it transcribed a recording on the CPU in Debian 12 and Ubuntu 22.04 containers.

A container isn't a real computer: signing in, a real reboot and GPUs are still to be tried.

## Not run anywhere yet

- A real Windows computer, and any model on Windows.
- An AMD GPU on Linux, an Intel GPU there for anything but Qwen3 speech, several NVIDIA GPUs, and NVIDIA on Windows.
- A real Mac with 8 or 16 GB of memory. A virtual one [has been tried](#macs-with-8-16-or-24-gb), without pictures.
- `local-base start` on a real Linux computer, outside a container.
- Your own `llama-server` on Linux ARM64 or macOS Intel.
- Real phones, microphones and screen readers.
