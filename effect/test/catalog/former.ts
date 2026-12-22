// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The built-in catalog plus the entries no longer offered, which many fixtures are written against. */
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { composeLayers } from "../../src/catalog/catalog.ts"

const DIR = join(import.meta.dir, "../../assets/catalog/former")

export const loadWithFormer = Effect.fn("test.catalog.loadWithFormer")(function* () {
  const files = fs
    .readFileSync(join(DIR, "order.txt"), "utf8")
    .split(/\s+/)
    .filter((rel) => rel !== "")
    .map((rel) => ({ path: join(DIR, rel), data: JSON.parse(fs.readFileSync(join(DIR, rel), "utf8")) as unknown }))
  return yield* Effect.fromResult(composeLayers(files, [], undefined))
})
