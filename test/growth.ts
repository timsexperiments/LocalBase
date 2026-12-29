// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Checks how work grows with its input. Two amounts are compared in one run, so a slow or busy computer passes too. */
import { expect } from "bun:test"

const PIECES = 32
/** Far from both 1 and PIECES, which leaves room for noise. */
const LIMIT = 8
const ATTEMPTS = 5

/** This process's own work in ms, not how long it waited for a turn. */
const processorTime = async (work: () => unknown) => {
  const from = process.cpuUsage()
  await work()
  const { user, system } = process.cpuUsage(from)
  return (user + system) / 1000
}

/** Fails when `work` takes several times what `like` does. */
export const expectWorkLike = async (like: () => unknown, work: () => unknown) => {
  let growth = Infinity
  for (let i = 0; i < ATTEMPTS && growth >= LIMIT; i++) {
    const usual = Math.max(1, await processorTime(like))
    growth = Math.min(growth, (await processorTime(work)) / usual)
  }
  expect(growth).toBeLessThan(LIMIT)
}

/**
 * Fails when `work` grows faster than its input. As much input in 32 pieces as in one is as much work, or a 32nd of it
 * if the work grows as the square. `make` gives an input of a size.
 */
export const expectWorkInStep = <A>(size: number, make: (size: number) => A, work: (input: A) => unknown) => {
  const [piece, whole] = [make(Math.floor(size / PIECES)), make(size)]
  return expectWorkLike(
    async () => {
      for (let i = 0; i < PIECES; i++) await work(piece)
    },
    () => work(whole)
  )
}
