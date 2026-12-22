// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The figures each memory refusal reports. */
import { expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { AdmissionError, admissionAttributes } from "../../src/memory/admission.ts"
import type { Reservation } from "../../src/memory/controller.ts"
import { type Demand, GIB } from "../../src/memory/estimate.ts"
import { controllerOf, failure, FakeHost, run, unsampled } from "./memorytest.ts"

type Gib = [unified: number, accelerator: number, confidence: string]
type Op =
  | ["available", number | null]
  | ["poll"]
  | ["reserve", string, ...Gib, materialize: boolean]
  | ["release", string]
  | ["check", ...Gib, releasing?: Array<string>]
  | ["start", string, ...Gib]

const demand = (unified: number, accelerator: number, confidence: string): Demand => ({
  unifiedBytes: Math.round(unified * GIB),
  hostBytes: Math.round(unified * GIB),
  acceleratorBytes: Math.round(accelerator * GIB),
  confidence
})

/** The attributes a refusal reports, in this order, then the sample's time and age. */
const FIELDS = [
  "reason",
  "pool",
  "measured_available_bytes",
  "reserve_bytes",
  "pending_bytes",
  "requested_bytes",
  "effective_available_bytes",
  "measured_pressure",
  "safety_state",
  "recovery_samples",
  "demand_confidence"
]

const figures = (err: unknown) => {
  if (!(err instanceof AdmissionError)) throw new Error(`not an admission error: ${String(err)}`)
  const attributes = new Map(admissionAttributes(err))
  expect(new Set(attributes.keys())).toEqual(new Set([...FIELDS, "sample_captured_at_ms", "sample_age_ms"]))
  return FIELDS.map((k) => attributes.get(k))
}

/** [scenario, operations, the refusal (or null) of each check and start] */
type Scenario = [string, Array<Op>, Array<Array<unknown> | null>]

const SCENARIOS = [
  [
    "system memory with pending",
    [
      ["available", 30],
      ["reserve", "llm", 8, 8, "measured", false],
      ["check", 14, 14, "estimated"]
    ],
    [
      [
        "system-memory",
        "system",
        32212254720,
        10307921510,
        8589934592,
        15032385536,
        23622320128,
        "normal",
        "healthy",
        0,
        "estimated"
      ]
    ]
  ],
  [
    "system memory switch credit",
    [
      ["available", 20],
      ["reserve", "image", 6, 6, "measured", true],
      ["check", 17, 17, "measured", ["image"]],
      ["check", 15, 15, "measured", ["image"]]
    ],
    [
      [
        "system-memory",
        "system",
        27917287424,
        10307921510,
        0,
        18253611008,
        27917287424,
        "normal",
        "healthy",
        0,
        "measured"
      ],
      null
    ]
  ],
  [
    "observed pressure",
    [
      ["available", 11],
      ["check", 1, 1, "measured"]
    ],
    [
      [
        "memory-pressure",
        "system",
        11811160064,
        10307921510,
        0,
        1073741824,
        11811160064,
        "normal",
        "healthy",
        0,
        "measured"
      ]
    ]
  ],
  [
    "hysteresis pressure",
    [
      ["available", 5],
      ["poll"],
      ["available", 40],
      ["poll"],
      ["check", 1, 1, "measured"],
      ["start", "stt", 1, 1, "measured"]
    ],
    [
      [
        "memory-pressure",
        "system",
        42949672960,
        10307921510,
        0,
        1073741824,
        42949672960,
        "normal",
        "critical",
        1,
        "measured"
      ],
      [
        "memory-pressure",
        "system",
        42949672960,
        10307921510,
        0,
        1073741824,
        42949672960,
        "normal",
        "critical",
        1,
        "measured"
      ]
    ]
  ],
  [
    "measurement unavailable",
    [
      ["available", null],
      ["check", 2, 2, "measured"]
    ],
    [
      [
        "measurement-unavailable",
        "system",
        "unavailable",
        10307921510,
        0,
        2147483648,
        "unavailable",
        "unknown",
        "healthy",
        0,
        "measured"
      ]
    ]
  ],
  [
    "gpu working set oversubscribed",
    [
      ["available", 60],
      ["reserve", "llm", 30, 30, "measured", true],
      ["check", 20, 20, "measured"],
      ["check", 20, 20, "measured", ["llm"]]
    ],
    [
      [
        "accelerator-memory",
        "gpu-working-set",
        "unavailable",
        "unavailable",
        "unavailable",
        21474836480,
        "unavailable",
        "unknown",
        "healthy",
        0,
        "measured"
      ],
      null
    ]
  ],
  [
    "gpu working set permanent",
    [
      ["available", 60],
      ["check", 50, 50, "estimated"]
    ],
    [
      [
        "accelerator-memory",
        "gpu-working-set",
        "unavailable",
        "unavailable",
        "unavailable",
        53687091200,
        "unavailable",
        "unknown",
        "healthy",
        0,
        "estimated"
      ]
    ]
  ],
  [
    "system capacity permanent",
    [
      ["available", 60],
      ["check", 56, 10, "measured"]
    ],
    [
      [
        "system-memory",
        "system",
        64424509440,
        10307921510,
        0,
        60129542144,
        64424509440,
        "normal",
        "healthy",
        0,
        "measured"
      ]
    ]
  ],
  [
    "start rejected",
    [
      ["available", 20],
      ["start", "image", 12, 12, "measured"],
      ["start", "image", 4, 4, "measured"]
    ],
    [
      [
        "system-memory",
        "system",
        21474836480,
        10307921510,
        0,
        12884901888,
        21474836480,
        "normal",
        "healthy",
        0,
        "measured"
      ],
      null
    ]
  ]
] as unknown as ReadonlyArray<Scenario>

test.each(SCENARIOS)("%s", async (_name, ops, results) => {
  const h = new FakeHost({ unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 48 * GIB }, 0)
  const c = controllerOf(unsampled(h))
  const reservations = new Map<string, Reservation>()
  const got: Array<unknown> = []
  const result = (err: unknown) => got.push(err === undefined ? null : figures(err))
  for (const op of ops) {
    switch (op[0]) {
      case "available":
        h.avail = op[1] === null ? -1 : Math.round(op[1] * GIB)
        break
      case "poll":
        await run(c.poll())
        break
      case "reserve": {
        const r = await run(c.reserve(op[1], demand(op[2], op[3], op[4])))
        if (op[5]) r.materialize(4242)
        reservations.set(op[1], r)
        break
      }
      case "release":
        reservations.get(op[1])?.release()
        break
      case "check":
        result(await failure(c.checkAdmission(demand(op[1], op[2], op[3]), op[4] ?? [])))
        break
      case "start": {
        const r = await run(Effect.result(c.reserve(op[1], demand(op[2], op[3], op[4]))))
        if (Result.isSuccess(r)) r.success.release()
        result(Result.isSuccess(r) ? undefined : r.failure)
        break
      }
    }
  }
  expect(got).toEqual(results)
})
