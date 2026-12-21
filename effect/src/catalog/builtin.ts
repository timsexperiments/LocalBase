// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The built-in catalog and the former built-in entries (internal/catalog/data and data/former).
 *
 * Go embeds the data files. Here they come from the published feed (catalog/feed-v2.json), which
 * is generated from those files: its models are data/order.txt's entries then data/former's, each
 * exactly as written. `bun build --compile` embeds the feed and both order files. The tests hold the
 * feed to the data files (renderFeeds).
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

/** The built-in entries, as their data files hold them, in order.txt order. */
export const builtInEntries = (): ReadonlyArray<JsonObject> => models.slice(0, BUILT_IN_FILES.length)

/** The former entries, as their data files hold them, in data/former/order.txt order. */
export const formerEntriesRaw = (): ReadonlyArray<JsonObject> => models.slice(BUILT_IN_FILES.length)
