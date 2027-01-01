// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Search services whose form is filled in already. Only names of fields, from public documents that allow use by
 * a program that hands results to a model. Read again before adding one: docs/web-search.md says what they ask.
 */
import type { Shape } from "./other.ts"

export interface Known {
  readonly id: string
  readonly name: string
  readonly address: string
  /** Where its own settings and keys are. */
  readonly site: string
  readonly shape: Shape
}

/** For a service nobody told of yet. */
export const PER_DAY = 100

export const PLAIN: Shape = {
  service: "other",
  method: "get",
  query_field: "q",
  key_in: "header",
  key_name: "",
  results_at: "",
  url_field: "",
  title_field: "",
  text_field: "",
  per_day: PER_DAY
}

export const KNOWN: ReadonlyArray<Known> = [
  {
    id: "brave",
    name: "Brave Search",
    // Without the second field its texts hold HTML.
    address: "https://api.search.brave.com/res/v1/web/search?count=20&text_decorations=false",
    site: "https://api-dashboard.search.brave.com",
    shape: {
      ...PLAIN,
      service: "brave",
      key_name: "X-Subscription-Token",
      results_at: "web.results",
      url_field: "url",
      title_field: "title",
      text_field: "description"
    }
  },
  {
    id: "kagi",
    name: "Kagi",
    address: "https://kagi.com/api/v1/search",
    site: "https://kagi.com/api",
    shape: {
      ...PLAIN,
      service: "kagi",
      method: "json",
      query_field: "query",
      results_at: "data.search",
      url_field: "url",
      title_field: "title",
      text_field: "snippet"
    }
  },
  {
    id: "marginalia",
    name: "Marginalia",
    address: "https://api2.marginalia-search.com/search?count=20",
    site: "https://about.marginalia-search.com/article/api/",
    shape: {
      ...PLAIN,
      service: "marginalia",
      query_field: "query",
      key_name: "API-Key",
      results_at: "results",
      url_field: "url",
      title_field: "title",
      text_field: "description"
    }
  }
]

export const SEARXNG = "searxng"
export const OTHER = "other"
export const knownService = (id: string): Known | undefined => KNOWN.find((k) => k.id === id)
