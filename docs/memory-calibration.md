# Memory calibration

LocalBase loads a model only when the memory it is expected to need is free. This page says where that figure comes from and how to add a measurement. For what a refusal means, see [why a model was refused](model-refusals.md).

## Where the figure comes from

The most trusted source available wins:

1. **Measured:** a record in [`assets/memory-measurements.json`](../assets/memory-measurements.json).
2. **Feed:** a peak published in the [catalog feed](user-catalog.md#the-catalog-feed) for exactly this file and revision.
3. **Estimate:** a formula over the file sizes and the model's shape, in `src/memory/`. Before a model is installed, its shape comes from the catalog, or a guess from its size, so the estimate can change once the file is here.

**On a Mac, a peak seen while the model ran raises the figure, and never lowers it.** A chat model may not have filled its prompt cache yet, and another model's memory depends on the request. The peak counts for the same file and launch settings, and exactly as it was seen. `local-base models forget-peaks <id>` clears it. Other systems record none.

LocalBase reads it with `footprint --vmObjectDirty`, every 5 seconds. Plain `footprint`, `ps` and Activity Monitor leave out memory that only the GPU has written to, which can be most of it. If the tool fails, the log says so and the figure stays.

A record applies only to the launch it was measured at: context size, slots and cache type for a chat model, the fixed launch for the others. Any other launch uses the next source.

The "planning minimum" that `models catalog` and `models show` print is the same figure admission uses, rounded up to a whole GiB. On a computer whose GPU has its own memory, the GPU's part is shown beside it. The minimum is for one stated launch. It isn't a hardware requirement.

The figure is a reservation, not a limit. The [reserve](memory-reserve-guide.md) and the pressure monitor still apply while a model runs.

## How the records were made

Every record so far comes from one computer, an Apple M-series with 64 GiB and macOS 26. Each model ran in a scratch LocalBase, launched exactly as the gateway launches it, with a short real workload. Chat models used 8,192 tokens of context, one slot, a q8_0 cache and flash attention.

Each record holds:

- **Accelerator memory:** what the runtime itself reports for its GPU buffers. On Apple Silicon the process's own memory below leaves most of this out. LocalBase adds 512 MiB for the rest of the runtime.
- **Host buffers:** what the runtime reports for the CPU.
- **Peak memory of the process,** sampled every 250 ms.
- **The whole of it** (`systemDeltaBytes`), where that is more than the figures above add up to. For video this is the largest drop in the system's free memory. For an image model it is the most that `footprint --vmObjectDirty` shows while the first picture after the start is made: the engine needs up to 1 GiB beside its GPU buffers then.

**Still estimated:** `qwen3.6-35b-a3b-iq4_nl_xl`, `qwen3.8-27b-q4_k_m`, `clef-q4_k_m`, both embedding models, `whisper-base-q8_0`, `whisper-large-v3-turbo-q5_0` and `kokoro-82m-v1.0-q8`.

## Adding a measurement

1. Run the model in a scratch LocalBase, with the launch settings above. Use the managed runtime, not one you built.
2. Send it real work, an image model at the largest size it is offered at (`src/catalog/imageSizes.ts`), and record its buffer reports from its log and its peak memory. For an image model, also sample `footprint --vmObjectDirty -p <pid>` from the start to the first picture. For video, sample the system's free memory.
3. Add a record to `assets/memory-measurements.json` with the model, its variant, the launch, the bytes, the date, the hardware and the method.
4. Run `bun scripts/catalog-feed.ts`, because the feed publishes these peaks, then `make check`.
