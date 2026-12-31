# The memory reserve

LocalBase keeps a reserve of memory free for the system. By default it's **15% of total memory, and at least 8 GiB**.

## When memory is short

LocalBase tries these in turn, and refuses only when none fits:

1. The usual load, stopping idle models of other types if that makes room.
2. A chat model without its prompt cache, so a repeated prompt is read again.
3. A chat model with 32,768, 16,384 and then 8,192 tokens of context, answering one request at a time. A context you fixed, with `--ctx-size` or explicit context mode, stays as it is.
4. **On a Mac with a GPU backend,** the smallest of those in memory kept for the computer. Idle models of other types stop first. It must leave a third of the reserve, and at least 2 GiB, and macOS must report no memory pressure. Replies may be slower.

**On a Mac, LocalBase also leaves room for loaded models to grow.** An idle image model can hold a few GB, and need over 10 GB more for its next picture. If every loaded model grew to its planned size, the memory left must still be what step 4 keeps free. Otherwise idle models stop, or the new model gets a smaller load. LocalBase can't measure this on Linux and Windows.

Chat and Running say when a model was loaded this way. A chat model goes back to its usual load when a request finds it idle and enough memory free, at most every five minutes. That means stopping it, so LocalBase counts on getting back no more than the model took when it loaded, where it could measure that, and wants at least 1 GiB to spare. If the usual load then doesn't fit after all, it tries again once at least 1 GiB more is free than that time, or after an hour. Each further failure doubles that hour, up to a day.

## When a model is refused or stopped

**On a Mac:**

| Check | Rule | Result |
| --- | --- | --- |
| Can never fit | Even the smallest load is larger than total minus what step 4 leaves free, or than the GPU working-set limit | 422 `model_too_large` |
| Pressure, no new loads, idle models stop | Free is under a quarter of the reserve or 1.5 GiB, or macOS warns while free is under the reserve | 503 `insufficient_memory` |
| Not enough free now | The smallest load would leave less than step 4 allows | 503 `insufficient_memory` |
| Critical | Free is under a sixth of the reserve or 1 GiB, or macOS reports critical pressure | **Running models are stopped** |

With 64 GiB, those lines are 3.2, 2.4 and 1.6 GiB. A reserve smaller than one of the GiB figures is used whole instead. All of these are judgement. On [a virtual Mac](#small-macs), macOS warned at about 1.3 to 1.7 GiB free with 8 GiB, and at 2.7 to 3.0 with 16.

**On Linux and Windows,** where LocalBase doesn't read the system's own pressure:

| Check | Rule | Result |
| --- | --- | --- |
| Can never fit | Model is larger than total minus reserve, or than the GPU working-set limit | 422 `model_too_large` |
| Pressure, no new loads | Free is under 1.25 × reserve | 503 `insufficient_memory` |
| Not enough free now | Free minus pending minus model is under the reserve | 503 `insufficient_memory` |
| Pressure monitor, critical | Free is under the reserve | **Running models are stopped** |

"Free" means free, speculative and inactive pages together.

## What the whole reserve means on each size of machine

A load that keeps the whole reserve follows these figures everywhere. On a Mac, a model can still load below them, as above.

| Total GiB | Reserve (stops models below this) | No new loads below | Free needed, 1 GiB model | Free needed, 4 GiB | Free needed, 8 GiB | Largest model ever |
| --- | --- | --- | --- | --- | --- | --- |
| 8 | 8.0 | 10.0 | can never load | can never load | can never load | 0.0 |
| 16 | 8.0 | 10.0 | 10.0 | 12.0 | 16.0 | 8.0 |
| 24 | 8.0 | 10.0 | 10.0 | 12.0 | 16.0 | 16.0 |
| 32 | 8.0 | 10.0 | 10.0 | 12.0 | 16.0 | 21.3 |
| 64 | 9.6 | 12.0 | 12.0 | 13.6 | 17.6 | 48.0 |
| 128 | 19.2 | 24.0 | 24.0 | 24.0 | 27.2 | 96.0 |

These follow from the rules above. They aren't measurements. The last column uses the working-set heuristic, so a real Mac may allow more. A model's demand is its estimate, which can exceed its file size.

- **8 GiB:** nothing can load beside the default reserve. On a Mac, a small transcription model may load inside it.
- **16 GiB:** an 8 GiB model needs all 16 GiB free, which can't happen on a running system. On Linux and Windows, running models stop as soon as free memory drops under 8 GiB.

## Changing it

Set the percentage and the minimum in a [configuration file](declarative-config.md), then restart:

```toml
[memory.systemReserve]
percent = 10
minimumGb = 3
```

A smaller reserve lets more models load, and lets free memory fall further before running ones are stopped. On a Mac, LocalBase may then stop and reload models more often, so that they never run out of memory together. If it falls too far, the whole computer can slow down. The options are in [the reserve analysis](internals/memory-reserve.md).

## Small Macs

The default was tried on a virtual Mac, with everyday apps open:

- **8 GiB:** Qwen3.5 4B was refused every time, also with 10% and 3 GiB. Whisper Base loaded 1 of 3 times, and 3 of 3 with the lower reserve.
- **16 GiB:** both loaded every time. A long chat had 16,384 tokens of context, and 131,072 with the lower reserve. In another test, with other programs taking memory beside a chat, the lower reserve left as little as 2.3 GiB free. macOS starts to warn before that, at about 2.7 to 3.0.

So the default stays as it is for 0.0.1. A virtual Mac has a virtual GPU, and pictures couldn't be tested on it. See [all results](internals/memory-reserve.md#what-a-virtual-mac-showed).

## Help by checking a real Mac

Nobody has tested this on a real 8 or 16 GiB Mac, and any new default needs that first. From a clone of the repository:

```sh
scripts/reserve-check.sh sample 300     # read-only, during normal use with a browser and apps open
scripts/reserve-check.sh probe          # allocates memory in steps; save your work first
```

`probe` refuses to start if LocalBase or a model runtime is running, or on more than 24 GiB. It stops at 4 GiB free, at any macOS pressure above normal, at half the machine's memory, or after 5 minutes. To test closer to a line, pass a lower floor such as `probe 3`, at your own judgement.

Please report how much is free in normal use, when the pressure level or compressor moves, and whether the machine stayed responsive. **The script hasn't been run on a real small Mac yet.**
