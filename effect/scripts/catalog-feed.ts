// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Writes the published catalog feed, catalog/feed-v2.json, from assets/catalog and
 * assets/memory-measurements.json.
 *
 *   bun effect/scripts/catalog-feed.ts          # write the feed
 *   bun effect/scripts/catalog-feed.ts --check  # exit 1 if it is out of date
 */
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { renderFeed } from "../src/catalog/feedgen.ts"
import { publish, REPO } from "./generated.ts"

const assets = join(REPO, "effect/assets")
const measurements = readFileSync(join(assets, "memory-measurements.json"), "utf8")
const feed = await Effect.runPromise(renderFeed(measurements, join(assets, "catalog")))
publish("effect/scripts/catalog-feed.ts", {
  "catalog/feed-v2.json": feed
})
