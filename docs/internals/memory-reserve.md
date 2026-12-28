# The memory reserve: analysis and proposal

This is the reasoning behind [the memory reserve](../memory-reserve-guide.md), and an open proposal to lower its default. **The default hasn't changed.** The figures below follow from the rules. The proposed percentages and minimums are judgement, not measurements.

**On a Mac the reserve is now a preference:** a load may take two thirds of it when nothing smaller fits, and macOS's own pressure level helps decide when models stop. The rules and figures below describe the whole reserve, which still applies in full on Linux and Windows. See [when memory is short](../memory-reserve-guide.md#when-memory-is-short).

## Summary

- **On an 8 GiB computer, nothing can load.** The 8 GiB minimum equals all its memory.
- **On 16 GiB, a model can be 8 GiB on paper,** but any model needs at least 10 GiB free, and an 8 GiB one needs all 16.
- **On 64 GiB, the reserve is 9.6 GiB,** so a 24 GiB model needs 33.6 GiB free.
- **Recommendation: 10%, at least 3 GiB.** Check it on a real 8 or 16 GiB Mac first.

## How it works

`reserve = max(minimum, percent of total)`, in `src/memory/controller.ts`. The default is 15% and 8 GiB.

| Check | Rule | Result |
| --- | --- | --- |
| Can never fit | model > total − reserve, or model > GPU working-set limit | 422 `model_too_large` |
| Pressure, no new loads | free < 1.25 × reserve | 503 `insufficient_memory` |
| Not enough free now | free − pending − model < reserve | 503 `insufficient_memory` |
| Critical | free < reserve | Running models are **stopped** |

So a model needs `max(1.25 × reserve, model + reserve)` free. **Lowering the reserve moves every one of these lines.** On 64 GiB, going from 15% to 10% lets free memory fall from 9.6 to 6.4 GiB before running models are stopped. That is the main risk.

## Options

"Free needed" is for a model of 1, 4 and 8 GiB. The last column uses the working-set heuristic, so a real Mac may allow more.

**Today: 15%, at least 8 GiB**

| Total GiB | Reserve | No new loads below | 1 GiB | 4 GiB | 8 GiB | Largest model |
| --- | --- | --- | --- | --- | --- | --- |
| 8 | 8.0 | 10.0 | never | never | never | 0.0 |
| 16 | 8.0 | 10.0 | 10.0 | 12.0 | 16.0 | 8.0 |
| 24 | 8.0 | 10.0 | 10.0 | 12.0 | 16.0 | 16.0 |
| 32 | 8.0 | 10.0 | 10.0 | 12.0 | 16.0 | 21.3 |
| 64 | 9.6 | 12.0 | 12.0 | 13.6 | 17.6 | 48.0 |
| 128 | 19.2 | 24.0 | 24.0 | 24.0 | 27.2 | 96.0 |

**Proposed: 10%, at least 3 GiB**

| Total GiB | Reserve | No new loads below | 1 GiB | 4 GiB | 8 GiB | Largest model |
| --- | --- | --- | --- | --- | --- | --- |
| 8 | 3.0 | 3.8 | 4.0 | 7.0 | never | 5.0 |
| 16 | 3.0 | 3.8 | 4.0 | 7.0 | 11.0 | 10.7 |
| 24 | 3.0 | 3.8 | 4.0 | 7.0 | 11.0 | 16.0 |
| 32 | 3.2 | 4.0 | 4.2 | 7.2 | 11.2 | 21.3 |
| 64 | 6.4 | 8.0 | 8.0 | 10.4 | 14.4 | 48.0 |
| 128 | 12.8 | 16.0 | 16.0 | 16.8 | 20.8 | 96.0 |

A 2 GiB minimum would let a 1 GiB model run with 3 GiB free, but nothing shows that waiting until 2 GiB to stop models is safe. A cap at 8 GiB differs only above 80 GiB, and would need a new setting.

A reserve is saved with a data directory's settings, so a new default reaches only new ones.

## What isn't known

One 64 GiB Mac was sampled for a minute with a model loaded. It had 27 to 29 GiB free, and macOS reported no pressure. That doesn't show where pressure begins.

Run this on a real Mac with 8 to 24 GiB before a default changes. Nobody has yet.

```sh
scripts/reserve-check.sh sample 300     # read-only, during normal use
scripts/reserve-check.sh probe          # allocates memory in steps; save your work first
```

Record how much is free in normal use, at what point the pressure level or compressor moves, and whether the computer stays responsive.

## Known gap

An 8 GiB model on 16 GiB passes the "can never fit" check, because it would fit an empty computer. It then needs all 16 GiB free, so it can never load, yet it answers 503 with `Retry-After`. A 422 would be honest. That needs a figure for what the system always holds, which LocalBase doesn't have. The proposal makes this rarer but doesn't remove it.
