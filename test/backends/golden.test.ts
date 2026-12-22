// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Exact bytes: custom files and their errors, and resolutions for a set of
 * models, hosts and choices.
 */
import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import * as B from "../../src/backends/backends.ts"
import { decodeModel, variantById } from "../../src/models/model.ts"
import { marshal } from "../../src/shared/json.ts"
import golden from "./backends.golden.json" with { type: "json" }
import { tempDir } from "../models/helpers.ts"

test("custom files are read as recorded", () => {
  const dir = tempDir()
  golden.decode.forEach((row: { input: string; error?: string; marshal?: string }, i) => {
    const path = join(dir, `${i}.json`)
    fs.writeFileSync(path, row.input)
    const r = B.readCustomSync(path)
    if (r instanceof B.BackendError) {
      expect([row.input, r.message]).toEqual([row.input, row.error ?? "<no error>"])
      // The golden holds the definition with its validation error; here only the error.
    } else {
      expect([row.input, row.error]).toEqual([row.input, undefined])
      expect(marshal(B.definitionValue(r))).toBe(row.marshal ?? "")
    }
  })
})

test("resolutions are written as recorded", () => {
  const reg = B.loadSync("")
  for (const row of golden.resolve) {
    const { name, model, host, choice, missing } = JSON.parse(row.input)
    const read = decodeModel(JSON.stringify(model))
    if ("error" in read) throw new Error(read.error)
    const inspections = new Map(
      Object.entries<ReadonlyArray<string> | null>(missing ?? {}).map(([id, files]) => [
        id,
        { variant: variantById(read.model, id)!, missing: files ?? [], problems: [] }
      ])
    )
    const sel = B.resolve(reg, read.model, B.host(host), inspections, choice ?? undefined)
    expect([name, marshal(B.selectionValue(sel))]).toEqual([name, row.selection])
  }
})
