<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Soak and load test

`bench/soak.ts` runs a real gateway on a temporary data directory, over fake backends, and looks for anything that grows or is left behind. It needs no models. It is opt-in: `bun test` doesn't run it.

```sh
bun bench/soak.ts                 # about a minute
bun bench/soak.ts --minutes 30    # long enough to show a slow leak
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--minutes` | 1 | How long the traffic lasts |
| `--port-base` | 28300 | The first of the 15 ports it may use |
| `--out` | none | Writes every sample to this JSON file |

1. It measures the gateway's overhead against the same backend called directly.
2. It restarts the gateway under load, once with SIGTERM and once with SIGKILL.
3. It sends chat, media, detached runs, admin reads, web pages, bad keys, model switches and queue-full bursts, and kills backends. After each round the traffic stops, and it samples the idle gateway.
4. It measures the overhead again, stops the gateway, and looks for processes and files left behind.

It prints a pass or fail for each limit and exits with 1 if any fails. Growth compares the last quarter of the samples with the second quarter, when caches are warm. A request that fails during a restart, a crash or a burst counts separately, but one that hangs is a failure.

Resident memory includes pages the gateway has freed and the system hasn't taken back, so it rises for the first few minutes. On macOS, don't use the memory footprint to look for a leak: it misses freed pages that Bun uses again until the system reclaims them, then jumps.

The run stops if the gateway writes more than 3 GB or less than 25 GB of disk is free.
