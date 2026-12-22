// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The catalog shipped in the binary, read from the published feed (catalog/feed-v2.json). The feed
 * holds the entries of data/order.txt and then those of data/former/order.txt, each as written.
 * The latter are no longer offered.
 */
import feed from "../../../catalog/feed-v2.json" with { type: "json" }
import formerOrder from "../../../internal/catalog/data/former/order.txt" with { type: "text" }
import order from "../../../internal/catalog/data/order.txt" with { type: "text" }

type JsonObject = { readonly [k: string]: unknown }

const fields = (s: string) => s.split(/\s+/).filter((x) => x !== "")

/** The order files' entries (paths under data/ and data/former/). */
export const BUILT_IN_FILES: ReadonlyArray<string> = fields(order)
export const FORMER_FILES: ReadonlyArray<string> = fields(formerOrder)

const models: ReadonlyArray<JsonObject> = feed.models as ReadonlyArray<JsonObject> // each a data file's object

/** The entries on offer, in order.txt order. */
export const builtInEntries = (): ReadonlyArray<JsonObject> => models.slice(0, BUILT_IN_FILES.length)

/** The entries no longer offered. */
export const formerEntriesRaw = (): ReadonlyArray<JsonObject> => models.slice(BUILT_IN_FILES.length)
