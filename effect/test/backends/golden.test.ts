// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Byte-for-byte parity with the Go build: backends.golden.json was written by Go (a throwaway test in
 * internal/backends; see docs/port/backends.md) and holds json.MarshalIndent of every built-in,
 * ReadCustom's errors and json.Marshal of what it decoded for a set of files, and json.Marshal of
 * Resolve for a set of models, hosts and choices.
 */
import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import * as B from "../../src/backends/backends.ts"
import * as J from "../../src/models/gojson.ts"
import { modelCodec, variantById } from "../../src/models/model.ts"
import golden from "./backends.golden.json" with { type: "json" }
import { tempDir } from "../models/helpers.ts"

test("built-ins marshal as Go's", () => {
  const reg = B.loadSync("")
  const got: Record<string, string> = {}
  for (const d of reg.all()) got[d.id] = B.marshalDefinitionIndent(d)
  expect(got).toEqual(golden.builtins)
})

test("custom files read as Go reads them", () => {
  const dir = tempDir()
  golden.decode.forEach((row: { input: string; error?: string; marshal?: string }, i) => {
    const path = join(dir, `${i}.json`)
    fs.writeFileSync(path, row.input)
    const r = B.readCustomSync(path)
    if (r instanceof B.BackendError) {
      expect([row.input, r.message]).toEqual([row.input, row.error ?? "<no error>"])
      // Go returns the decoded definition with its validation error; here only the error.
    } else {
      expect([row.input, row.error]).toEqual([row.input, undefined])
      expect(B.marshalDefinition(r)).toBe(row.marshal ?? "")
    }
  })
})

const scenarioCodec = J.struct("scenario", "backends.scenario", {
  name: J.field(J.string),
  model: J.field(J.ptr(modelCodec)),
  host: J.field(B.hostCodec),
  choice: J.field(J.ptr(B.choiceCodec)),
  missing: J.field(J.stringMap(J.slice(J.string)))
})

test("resolve marshals as Go's", () => {
  const reg = B.loadSync("")
  for (const row of golden.resolve) {
    const { value: s, err } = J.unmarshal(row.input, scenarioCodec)
    expect(err).toBeUndefined()
    const m = s.model!
    const inspections = new Map(
      Object.entries(s.missing).map(([id, missing]) => [id, { variant: variantById(m, id)!, missing, problems: [] }])
    )
    const sel = B.resolve(reg, m, s.host, inspections, s.choice)
    expect([s.name, J.marshal(sel, B.selectionCodec)]).toEqual([s.name, row.selection])
  }
})
