// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/uuidv4/uuidv4_test.go: uuidv4.New is crypto.randomUUID() here (PORTING.md), and this holds
// it to the same contract.
import { expect, test } from "bun:test"

test("crypto.randomUUID is a random version 4 UUID", () => {
  const form = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  const seen = new Set<string>()
  for (let i = 0; i < 1000; i++) {
    const id = crypto.randomUUID()
    expect(id).toMatch(form)
    expect(seen.has(id)).toBe(false)
    seen.add(id)
  }
})
