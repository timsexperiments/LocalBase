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
  /** A key that its documents give to everyone, so it is no secret. */
  readonly openKey?: string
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
    openKey: "public",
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
