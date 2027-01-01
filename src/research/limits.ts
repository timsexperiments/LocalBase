// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** How far one research may go. The gateway keeps to these, whatever a model asks for. */
export interface Limits {
  /** Sub-questions in a plan. */
  readonly parts: number
  /** Rounds of searching and reading. */
  readonly levels: number
  readonly searches: number
  readonly searchesPerLevel: number
  /** How long searching rests after each refusal in a row. After the last it is given up. */
  readonly pausesMs: ReadonlyArray<number>
  readonly pages: number
  readonly pagesPerLevel: number
  /** Pages asked for, with those that couldn't be read. */
  readonly tried: number
  readonly fetchedAtOnce: number
  readonly perSite: number
  /** Links followed one after another from a search result. */
  readonly linkSteps: number
  /** For searching and reading. What is found by then is written up. */
  readonly lookMs: number
  /** For everything after Start. */
  readonly totalMs: number
}

export const LIMITS: Limits = {
  parts: 6,
  levels: 4,
  searches: 12,
  searchesPerLevel: 6,
  pausesMs: [15_000, 30_000, 60_000, 120_000, 240_000],
  pages: 24,
  pagesPerLevel: 9,
  tried: 48,
  fetchedAtOnce: 3,
  perSite: 4,
  linkSteps: 2,
  lookMs: 20 * 60_000,
  totalMs: 35 * 60_000
}

export const MAX_QUESTION = 2000
export const MAX_PART = 300
