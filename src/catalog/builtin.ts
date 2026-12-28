// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The catalog shipped in the binary, read from the published feed (catalog/feed-v2.json). The feed
 * holds the entries of assets/catalog/order.txt and then those no longer offered.
 */
import feed from "../../catalog/feed-v2.json" with { type: "json" }
import order from "../../assets/catalog/order.txt" with { type: "text" }

type JsonObject = { readonly [k: string]: unknown }

const fields = (s: string) => s.split(/\s+/).filter((x) => x !== "")

/** The order file's entries (paths under assets/catalog/). */
export const BUILT_IN_FILES: ReadonlyArray<string> = fields(order)

const models: ReadonlyArray<JsonObject> = feed.models as ReadonlyArray<JsonObject> // each a data file's object

/** The entries on offer, in order.txt order. */
export const builtInEntries = (): ReadonlyArray<JsonObject> => models.slice(0, BUILT_IN_FILES.length)

/** The name of a model that was in the catalog and no longer is, or undefined. */
export const retiredName = (id: string): string | undefined => {
  const entry = models.slice(BUILT_IN_FILES.length).find((m) => m["modelId"] === id)
  return entry && String(entry["displayName"])
}

/** Every id the published feed describes; a downloaded feed may not provide any of them. */
export const reservedIds = (): ReadonlySet<string> => new Set(models.map((m) => String(m["modelId"])))
