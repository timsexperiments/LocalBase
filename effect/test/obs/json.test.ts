// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { marshalParsed, marshalSorted } from "../../src/obs/json.ts"

test("sorted JSON normalizes keys and values and preserves special data keys", () => {
  const value = { z: [5n, "\ud800", "<&>"], a: { ["__proto__"]: true, "\ud800": 1, "\ud801": 2 } }
  expect(marshalSorted(value)).toBe('{"a":{"__proto__":true,"�":2},"z":[5,"�","\\u003c\\u0026\\u003e"]}')
})

test("parsed events preserve sorted wire encoding, including nested keys and escaping", () => {
  for (const event of [
    { choices: [{ delta: { content: "🌊 <script>&\u2028" }, index: 0 }], model: "local" },
    { choices: [{ index: 0, delta: { reasoning: "later", content: "earlier" } }] },
    { a: "\ud800", b: { "\udfff": true } },
    { a: { ["__proto__"]: true, "\uE000": 1, "🌊": 2 } },
    { z: [], a: null }
  ])
    expect(marshalParsed(event)).toBe(marshalSorted(event))
})
