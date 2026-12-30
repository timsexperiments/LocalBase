# Memory calibration

LocalBase loads a model only when the memory it is expected to need is free. This page says where that figure comes from and how to add a measurement. For what a refusal means, see [why a model was refused](model-refusals.md).

## Where the figure comes from

The most trusted source available wins:

1. **Observed:** the peak this computer saw while running the same file with the same launch settings. Only macOS can measure this in full. `local-base models forget-peaks <id>` clears it.
2. **Measured:** a record in [`assets/memory-measurements.json`](../assets/memory-measurements.json).
3. **Feed:** a peak published in the [catalog feed](user-catalog.md#the-catalog-feed) for exactly this file and revision.
4. **Estimate:** a formula over the file sizes and the model's shape, in `src/memory/`. Before a model is installed, its shape comes from the catalog, or a guess from its size, so the estimate can change once the file is here.

An image, video, speech or transcription model is different: its peak depends on the request, so an observed peak only ever raises its figure.

A record applies only to the launch it was measured at: context size, slots and cache type for a chat model, the fixed launch for the others. Any other launch uses the next source.

LocalBase adds a margin of 512 MiB or 10%, whichever is larger, to an observed peak. The other figures are used as they are.

The "planning minimum" that `models catalog` and `models show` print is the same figure admission uses, rounded up to a whole GiB. On a computer whose GPU has its own memory, the GPU's part is shown beside it. The minimum is for one stated launch. It isn't a hardware requirement.

The figure is a reservation, not a limit. The [reserve](memory-reserve-guide.md) and the pressure monitor still apply while a model runs.

## How the records were made

Every record so far comes from one computer, an Apple M-series with 64 GiB and macOS 26. Each model ran in a scratch LocalBase, launched exactly as the gateway launches it, with a short real workload. Chat models used 8,192 tokens of context, one slot, a q8_0 cache and flash attention.

Each record holds:

- **Accelerator memory:** what the runtime itself reports for its GPU buffers. On Apple Silicon this isn't part of the process's own memory, so that figure alone would be too low.
- **Host buffers:** what the runtime reports for the CPU.
- **Peak memory of the process,** sampled every 250 ms.
- **For video,** also the largest drop in the system's free memory.

**Still estimated:** `qwen3.6-35b-a3b-iq4_nl_xl`, `qwen3.8-27b-q4_k_m`, `clef-q4_k_m`, both embedding models, `whisper-base-q8_0`, `whisper-large-v3-turbo-q5_0` and `kokoro-82m-v1.0-q8`.

## Adding a measurement

1. Run the model in a scratch LocalBase, with the launch settings above. Use the managed runtime, not one you built.
2. Send it real work, an image model at the largest size it is offered at (`src/catalog/imageSizes.ts`), and record its buffer reports from its log and its peak memory. For video, sample the system's free memory as well.
3. Add a record to `assets/memory-measurements.json` with the model, its variant, the launch, the bytes, the date, the hardware and the method.
4. Run `bun scripts/catalog-feed.ts`, because the feed publishes these peaks, then `make check`.
