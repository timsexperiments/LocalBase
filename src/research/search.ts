// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** All that research knows of a search service: words go in, and results or a refusal come out. */
import type { Effect } from "effect"

/** What a search may ask for besides the web at large. A service that can't tell them apart ignores it. */
export const KINDS = ["news", "science"] as const
export type Kind = (typeof KINDS)[number]
export const kindOf = (v: unknown): Kind | undefined => KINDS.find((k) => k === v)

/** Longer words than this are no search. */
export const MAX_WORDS = 200

export interface Hit {
  readonly title: string
  readonly url: string
  readonly snippet: string
}

export interface Refusal {
  readonly message: string
  /** Whether the same search may be answered in a while. */
  readonly later: boolean
}

/** E is what else can go wrong besides a refusal. */
export type SearchService<E = never> = (
  words: string,
  kind: Kind | undefined
) => Effect.Effect<ReadonlyArray<Hit>, Refusal | E>
