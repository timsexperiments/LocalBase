# Find and install models

LocalBase comes with a small catalog of tested models. You can also add models from Hugging Face, from a link or from a file on your computer.

In the web interface, open **Get models**. The search box finds tested models as you type. Send the search to look on Hugging Face too, or paste a link to a repository there. **Import a model file** takes a file, a repository or a link. The rest of this page uses the command line. Add `--json` to any command for a script.

## Start with a task

```sh
local-base models recommend --task coding
local-base models catalog --capability tool-calling --fits
local-base models show qwen3.5-4b-q4_k_m
local-base models install qwen3.5-4b-q4_k_m
```

`recommend` changes nothing. It names two models that a backend on this computer can run, or one when they are the same:

- **Quick start:** the smallest tested download, or one you already have. Of two models with the same weights, it is the one that does more, such as read pictures. On a computer with unified memory it must also fit in the memory free now.
- **Best for this computer:** the largest tested model that is likely to load on this computer, if need be [with less context or part of the reserve](memory-reserve-guide.md#when-memory-is-short). It says when you must close other apps first. There is none for `image`, where file size says little.

With `--json`, these are `recommendedModelId` and `bestModelId`. `bestFreeFirstBytes` is how much more memory must be free, or `null` when that isn't known. The web interface offers both for chat. If nothing fits the memory free now, its quick start says to close other apps first.

The tasks are `chat`, `coding`, `embeddings`, `decisions`, `transcription`, `speech`, `image`, `image-edit` and `video`. `--max-weights-mb` limits the download, not counting runtimes.

`models provision` does it in one step: it shows a plan, and with `--apply` it downloads the model, verifies it and makes it the default.

```sh
local-base models provision --task embeddings
local-base models provision --task embeddings --model qwen3-embedding-0.6b-q8_0 --apply
```

`--select-only` keeps your current default. `--start-and-check` also starts the service and sends a test request to a chat, coding, embedding or decision model.

A tool-calling label means a model can call tools, not that it does so well. In the catalog it is what the model was made for; LocalBase [tries it](tools.md#which-models-use-tools) once the model runs here. Try your own examples, or the [coding benchmark](agent-benchmark.md), before you rely on it.

### The built-in catalog

"Planning minimum" is the memory LocalBase asks for before it loads the model, on a computer with unified memory. [The reserve](memory-reserve-guide.md) is on top. `local-base models catalog` shows the figures for your computer.

| Job | Model | What it is | Planning minimum |
| --- | --- | --- | --- |
| Chat, compact | `qwen3.5-4b-q4_k_m` | Qwen3.5-4B, text only | 5 GiB |
| Chat, compact, with images | `qwen3.5-4b-vision-q4_k_m` | Qwen3.5-4B with its picture part | 5 GiB |
| Chat, larger | `qwen3.8-27b-q4_k_m` | Qwen3.8-27B, text only | 19 GiB, estimated |
| Chat, larger, with images | `qwen3.6-35b-a3b-iq4_nl_xl` | Qwen3.6-35B-A3B, mixture of experts | 21 GiB, estimated |
| Embeddings | `qwen3-embedding-0.6b-q8_0` | 1024 dimensions | 2 GiB, estimated |
| Embeddings, larger | `qwen3-embedding-4b-q4_k_m` | 2560 dimensions | 5 GiB, estimated |
| Decisions | `clef-flash-q4_k_m` | Cloudflare Clef Flash, 9B | 10 GiB |
| Decisions, larger | `clef-q4_k_m` | Cloudflare Clef, 27B | 23 GiB, estimated |
| Transcription | `whisper-base-q8_0` | Whisper base, many languages | 1 GiB, estimated |
| Transcription, recommended | `whisper-large-v3-turbo-q5_0` | Whisper large-v3-turbo, compact | 2 GiB, estimated |
| Transcription, larger | `whisper-large-v3-turbo` | Whisper large-v3-turbo, many languages, no translation | 2 GiB |
| Speech | `qwen3-tts-1.7b-base-q4_k_m` | Qwen3-TTS, with voice cloning | 5 GiB |
| Speech, small, experimental | `kokoro-82m-v1.0-q8` | Kokoro-82M, English | 2 GiB, estimated |
| Images, fast | `dreamshaper-8-lcm` | Stable Diffusion 1.5, 4 steps | 5 GiB |
| Images | `flux2-klein-4b-q4_0` | FLUX.2-klein-4B, 4 steps | 12 GiB |
| Images | `z-image-turbo-q4_0` | Z-Image-Turbo, 8 steps | 13 GiB |
| Image editing | `juggernaut-xl-v9` | Juggernaut XL v9 (SDXL) | 15 GiB |
| Video, experimental | `fastwan2.2-ti2v-5b-q6_k` | FastWan2.2, text and first frame | 16 GiB |

The planning minimum isn't all that must be free, because LocalBase also keeps memory for the computer. `models show <id>` says what a model needs free, and whether it can load:

- **Fits:** at its usual size.
- **Tight fit:** only with less context, or by taking part of the memory kept for the computer.
- **Unlikely to load:** only with nearly all memory free. Or a model other than a chat model needs more than an NVIDIA GPU's memory.
- **Never loads here:** it is always refused.

Experimental models need `allowExperimental = true` in a [configuration file](declarative-config.md).

## Add a model from Hugging Face

```sh
local-base models search qwen 0.5b --preview
local-base models add hf:Qwen/Qwen2.5-0.5B-Instruct-GGUF:Q4_K_M --dry-run
local-base models add hf:Qwen/Qwen2.5-0.5B-Instruct-GGUF:Q4_K_M --install
```

- **Search** lists what LocalBase can run, by downloads. Use `--kind stt` for transcription and `--kind image` for images. `--preview` also shows file sizes and whether they are likely to fit.
- **After the repository,** name a quantization (`:Q8_0`) or an exact file (`:path/to/file.gguf`). Without one, LocalBase picks Q4_K_M or the nearest it finds. If it can't tell, it lists the files.
- **`--dry-run`** shows the exact revision, files, checksums, license and estimated memory. To be sure you get what you reviewed, pass that revision back with `--expect-revision <commit>`.
- **`--install`** downloads it too. Without it, only the catalog entry is saved.

Every entry pins a revision and each file's checksum. What it can add:

| Type | From |
| --- | --- |
| Chat | A repository with GGUF files, including split files and image projectors |
| Embeddings | A repository with GGUF files, marked as an embedding model |
| Transcription | A repository with whisper.cpp `ggml-*.bin` files |
| Images | A single-file Stable Diffusion checkpoint, FLUX.1, FLUX.2 klein or Z-Image-Turbo |
| Image styles | A LoRA for FLUX.1 schnell, FLUX.2 klein, Z-Image-Turbo, SDXL 1.0 or Stable Diffusion 1.5. `lora_strength` (0 to 2) in a request changes how strongly it applies |

Anything else is refused with the reason. So are `.ckpt` files, which can run code when they are loaded.

**Only add models from publishers you trust.** Model files are opened with your user account.

If LocalBase wouldn't choose a backend for the model by itself on this computer, the preview says so before you download it. You can still add it and [choose a backend](#choose-a-backend).

### Gated and private repositories

Accept the model's terms on Hugging Face, then save a token on the **Find more models** page, or set `HF_TOKEN`. LocalBase sends it only to Hugging Face and never shows it again.

`local-base configure --hf-token <token>` works too, but other users of the computer can see a command line while it runs, and it stays in your shell history.

## Import from a link or a file

```sh
local-base models import ./model.gguf --task chat
local-base models import https://example.org/model.gguf --task chat --dry-run
local-base models import https://example.org/model.gguf --task chat --id my-chat --sha256 <checksum> --yes
```

**Only import files you trust.** LocalBase can't vouch for a custom source, so it asks you to confirm one with `--yes`. A checksum from the publisher proves you got their file. One worked out after the download only says which file you have.

With `--json`, a dry run's `data.status` says what is still needed:

| Status | What to do |
| --- | --- |
| `confirm_source` | Nothing has been contacted yet. Check the address, then add `--yes` |
| `choose_file` | Pick one of `data.plan.choices` with `--file` |
| `choose_task` | Say what the model does with `--task` |
| `planned` | Ready. Leave out `--dry-run` to import |

- **A private address,** such as a mirror on your network, needs `--allow-private`. Plain HTTP also needs `--allow-http`.
- **A private download** needs headers. Save them with `local-base auth-profiles add` and name them with `--auth-profile`. Don't put a password in a link.
- **An interrupted import** picks up where it stopped if the source allows it.

An import isn't a catalog entry, so name it yourself in requests. `local-base models list` shows it with where it came from. `local-base models inspect <id>` shows what was found in its files, and `local-base models delete <id>` removes it with its files.

### Choose a backend

LocalBase picks the program that runs a model. If it finds none that fits, the import is kept and you can choose one:

```sh
local-base models backend my-chat                       # what can run it, and why not
local-base models backend my-chat --set llama.cpp-cpu
local-base models backend my-chat --auto                # back to automatic
```

### Use your own backend

`local-base backends add --file <definition.json>` registers your own program. It runs as you, so add only what you trust.

**Environment:** your program gets the basics, such as `PATH`, `HOME`, the locale and library paths, and GPU settings such as `CUDA_*`, `NVIDIA_*`, `HIP_*`, `ROCR_*`, `GGML_*` and `VK_*`. With an NVIDIA GPU, `CUDA_VISIBLE_DEVICES` names [the one the model was planned for](platforms.md#several-nvidia-gpus). On Linux with an NVIDIA GPU, a Vulkan backend also gets `GGML_VK_DISABLE_HOST_VISIBLE_VIDMEM=1`, [unless you set it yourself](internals/native-runtimes.md#card-memory-on-nvidia-and-linux) for `serve` or the service. It gets nothing else from the gateway's environment. If it needs more, such as `HF_HOME`, make `launch.command` a script that sets it and then runs the program with `exec`.

**Key:** any web page in your browser can reach your program's port. For a `process-openai/v1` backend, LocalBase puts a new key in `LOCALBASE_BACKEND_KEY` at each start and sends it as `Authorization: Bearer <key>` with every request, including the health check. Make your program require it. For a server that reads its key from another variable:

```sh
#!/bin/sh
export VLLM_API_KEY="$LOCALBASE_BACKEND_KEY"
exec vllm serve "$@"
```

## Remove a model

In the web interface, open the model in Models and choose "Remove". It says first how much space that frees. If the model is loaded it leaves memory, and if it was the default another installed model takes its place. A file you imported from this computer stays where it was, and so do files another model uses.

On the command line:

```sh
local-base models remove-weights qwen3.5-4b-q4_k_m   # preview removing a catalog model's files
local-base models remove-entry my-model               # an entry you added; its files stay
local-base models delete my-chat                      # an import, with its files
```

`remove-weights` needs the model deselected and the gateway stopped. Add `--yes` to remove the files.

## Your own catalog entries

Entries you add are JSON files in `<root>/catalog.d/`, one for each model, in the same form as [the built-in ones](../assets/catalog/). You can write them by hand. LocalBase builds its catalog from three layers, and a later one wins:

| Layer | Source | Shown as |
| --- | --- | --- |
| 1 | Built in | `qualified` |
| 2 | The [catalog feed](#the-catalog-feed) | `community` |
| 3 | `<root>/catalog.d/*.json` | `user` |

- **A new `modelId`** needs a complete entry.
- **An existing `modelId`** changes that entry. Each top-level field replaces the one below it, whole. Changing how a model launches (its files, context window or runtime options) marks it `modified` and drops its measured memory.
- **An entry you added earlier that later joins the built-in catalog** with the same files gives way to the built-in one.
- **A file with a mistake is skipped,** and the rest still load. Unknown fields count as mistakes. `local-base diagnostics` lists what was skipped and why.

To say that a model can't do something, whatever its files claim:

```json
"unsupportedCapabilities": [
  {
    "id": "tool-calling",
    "supported": false,
    "source": "declared",
    "verified": true,
    "reason": "It answers tool requests with plain text instead of tool calls."
  }
]
```

## The catalog feed

New models, and what the project learned about files on Hugging Face, can arrive between releases in [the feed](../catalog/feed-v2.json). **It is off by default,** and LocalBase then never contacts it. Turned on, a running gateway downloads it about once a day.

- **It isn't signed.** Whoever can change the address it comes from can add models to it. You still choose what to install.
- **It can only add models.** It can't change a built-in entry, and your own entries win over it.
- **It is checked:** the whole document against its checksum, then each entry, which must pin its files. One that fails is skipped.
- **It works offline.** The last good copy is kept.
- **It carries notes on particular files:** what doesn't work, and how much memory they used. Those apply only to exactly that revision.

```sh
local-base models feed status
local-base models feed use on                                  # or: off
local-base models feed refresh
local-base models feed use https://example.com/my-feed.json
```

A feed must use HTTPS, except on this computer. `LOCALBASE_CATALOG_FEED_URL` overrides the saved choice.

The Models page lists only tested models, so the feed's models don't appear in its list. See them with `local-base models catalog`.
