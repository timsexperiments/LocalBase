// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Models that were added before names were checked as they are now can be backed up and restored. */
import { expect, setDefaultTimeout, test } from "bun:test"
import { artifact, marshalModel, model, variant } from "../../src/models/model.ts"
import { cleanUpAfterAll, countOn, restored } from "./helpers.ts"
import { HEAVY_WORK_MS } from "../timeouts.ts"

setDefaultTimeout(HEAVY_WORK_MS)

cleanUpAfterAll()

test.skipIf(process.platform === "win32")("a root with such models is backed up and restored", async () => {
  const old: ReadonlyArray<readonly [id: string, ...files: ReadonlyArray<string>]> = [
    ["nul", "w.gguf"],
    ["com1.5-chat", "w.gguf"],
    ["ends.", "w.gguf"],
    ["files", "config.json", "Config.json"],
    ["streams", "model:v1.onnx"]
  ]
  const both = old.map(([id, ...files]) => {
    const variants = [variant({ id: "q4", artifacts: files.map((filename) => artifact({ filename })) })]
    const definition = marshalModel(model({ id, name: id, tasks: ["chat"], variants }))
    return `INSERT INTO imported_models (id, definition, created_at, updated_at) VALUES ('${id}', '${definition}', 'x', 'x')`
  })
  const { db } = await restored({ both, onto: "a new root" })
  const ids = old.map(([id]) => `'${id}'`).join(", ")
  expect(await countOn(db, `SELECT count(*) AS n FROM imported_models WHERE id IN (${ids})`)).toBe(old.length)
})
