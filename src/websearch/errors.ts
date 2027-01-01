// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Data } from "effect"

export type Reason =
  | "web_search_not_configured"
  | "web_search_unreachable"
  | "web_search_no_json"
  | "web_search_busy"
  | "web_search_key"
  | "web_search_limit"
  | "web_search_failed"
  | "web_page_not_a_result"
  | "web_page_blocked"
  | "web_page_not_text"
  | "web_page_failed"

/** A search or a page that failed, in words of our own: never what was searched for, nor an address. */
export class WebSearchError extends Data.TaggedError("WebSearchError")<{
  readonly code: Reason
  readonly message: string
  /** Whether the same may work in a while. */
  readonly later: boolean
}> {}

export const webError = (code: Reason, message: string, later = false) => new WebSearchError({ code, message, later })
