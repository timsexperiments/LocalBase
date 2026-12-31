# The memory reserve: analysis and proposal

This is the reasoning behind [the memory reserve](../memory-reserve-guide.md), and an open proposal to lower its default. **The default stays for 0.0.1,** after [a test on a virtual Mac](#what-a-virtual-mac-showed). The figures in the tables of options follow from the rules. The proposed percentages and minimums are judgement.

**On a Mac the reserve is now a preference:** a load may take two thirds of it when nothing smaller fits, and macOS's own pressure level helps decide when models stop. The rules and figures below describe the whole reserve, which still applies in full on Linux and Windows. See [when memory is short](../memory-reserve-guide.md#when-memory-is-short).

## Summary

- **On an 8 GiB computer, nothing can load beside the whole reserve.** The 8 GiB minimum equals all its memory.
- **On 16 GiB, a model can be 8 GiB on paper,** but any model needs at least 10 GiB free, and an 8 GiB one needs all 16.
- **On 64 GiB, the reserve is 9.6 GiB,** so a 24 GiB model needs 33.6 GiB free.
- **10%, at least 3 GiB, has more against it than for it on small Macs.** On 8 GiB, Whisper Base loaded 3 of 3 times and not 1, but chat still didn't load. On 16 GiB, chat already loads with today's reserve. The lower one gave it a longer context, but less was left free than when macOS starts to warn.

## How it works

`reserve = max(minimum, percent of total)`, in `src/memory/machine.ts`. The default is 15% and 8 GiB.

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

## What a virtual Mac showed

A virtual Mac with macOS 26.6 and 8 CPUs, on a busy M4 Max, ran both reserves with Safari, Mail, Notes and TextEdit open. Each was tried three times, except the long chat. "Free" is what LocalBase counts.

| | 8 GiB, today | 8 GiB, 10% / 3 GiB | 16 GiB, today | 16 GiB, 10% / 3 GiB |
| --- | --- | --- | --- | --- |
| Qwen3.5 4B loads | 0 of 3 | 0 of 3 | 3 of 3 | 3 of 3 |
| Whisper Base loads | 1 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| Context in a chat of 15,000 tokens, tried once | | | 16,384 | 131,072 |
| macOS warned while other programs took memory beside a chat on the GPU | | | 2 of 3 | 3 of 3 |
| Least free in that test | | | 3.2 to 7.6 GiB | 2.3 to 2.4 GiB |

- **Free with those apps open:** 3.4 GiB on 8 GiB and 8.7 on 16. Without them, 3.7 and 10.1. The chats on 16 GiB began with 10 to 13, because filling the memory before had emptied the file cache.
- **Where macOS warned:** at about 1.3 to 1.7 GiB free on 8 GiB, and 2.7 to 3.0 on 16. It reported critical pressure at 0.8 to 1.1 on 8 GiB. On 16 it did near 2.5, or 1.9 with a model loaded.
- **How quickly the computer responded** showed no clear difference between the two reserves.

**What this can't tell:**

- The GPU was virtual. Its speed and its use of memory can differ from a real Mac's. Most chats ran on the CPU, while LocalBase planned them as for the GPU.
- There are no results for pictures. DreamShaper loaded on 16 GiB, but the virtual GPU couldn't run it.
- No model was stopped for memory, so that is untested, and so is a chat that fills 131,072 tokens.
- Free memory is miscounted on a Mac. File cache that macOS marks active is left out, and apps' inactive memory is included, although macOS must compress or swap that first. The count was too low on an idle computer and too high on a nearly full one.

## What is still needed

Correct that count, then measure again on a real Mac with 8 to 24 GiB before a default changes. A value between the two reserves, from 16 GiB, may then be worth a try. Nobody has tried one.

```sh
scripts/reserve-check.sh sample 300     # read-only, during normal use
scripts/reserve-check.sh probe          # allocates memory in steps; save your work first
```

Record how much is free in normal use, at what point the pressure level or compressor moves, and whether the computer stays responsive.

## Known gap

An 8 GiB model on 16 GiB passes the "can never fit" check, because it would fit an empty computer. It then needs all 16 GiB free, so it can never load, yet it answers 503 with `Retry-After`. A 422 would be honest. That needs a figure for what the system always holds, which LocalBase doesn't have. The proposal makes this rarer but doesn't remove it.
