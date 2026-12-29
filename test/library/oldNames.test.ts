// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Models that were added before names were checked as they are now stay usable. */
import { expect, test } from "bun:test"
import { Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { importedDir } from "../../src/acquire/acquire.ts"
import { composeLayers } from "../../src/catalog/catalog.ts"
import { decodeStrict } from "../../src/catalog/spec.ts"
import { userEntryPath } from "../../src/catalog/user.ts"
import { installedModels } from "../../src/library/installed.ts"
import { importBytes } from "../../src/library/remove.ts"
import { artifact, marshalModel, model, ROLE_WEIGHTS, validate, variant } from "../../src/models/model.ts"
import { toSpec } from "../../src/models/toSpec.ts"
import { namesHere } from "../../src/shared/fileName.ts"
import { newTestLibrary, placeImport, run } from "./helpers.ts"

const onUnix = test.skipIf(process.platform === "win32")
const OLD: ReadonlyArray<readonly [id: string, ...files: ReadonlyArray<string>]> = [
  ["nul", "w.gguf"],
  ["com1.5-chat", "w.gguf"],
  ["ends.", "w.gguf"],
  ["files", "w.gguf", "config.json", "Config.json"],
  ["streams", "model:v1.onnx"]
]
const old = (id: string, files: ReadonlyArray<string>) => {
  const artifacts = files.map((filename, i) =>
    artifact({ filename, required: true, ...(i === 0 ? { role: ROLE_WEIGHTS } : {}) })
  )
  return model({ id, name: id, tasks: ["chat"], origin: "import", variants: [variant({ id: "q4", artifacts })] })
}

onUnix.each(OLD)(
  "an import %s with %s is listed, loaded and removed, and can't be added again",
  async (id, ...files) => {
    const l = await newTestLibrary()
    const m = old(id, files)
    expect(validate(m)).toBeDefined()
    expect(validate(m, namesHere("win32"))).toBe(id === "files" ? undefined : validate(m))
    await run(l.store.saveImportedModel(id, marshalModel(m)))
    for (const file of files) placeImport(l, id, file)

    expect(await run(installedModels(l.root, l.catalog, l.store, ["llm"]))).toMatchObject([{ id, complete: true }])
    const [entry] = await run(l.imported())
    expect(toSpec(entry!.model, entry!.model.variants[0]!)?.artifacts.map((a) => a.filename)).toEqual([...files])
    expect(Result.isSuccess(importBytes(l.root.dir, entry!))).toBe(true)
    await run(l.deleteImported(entry!))
    expect(fs.existsSync(importedDir(l.root.dir, id))).toBe(false)
  }
)

onUnix("a catalog entry someone wrote before stays, and the same one from the feed or a new one doesn't", async () => {
  const raw = {
    ...{ modelId: "nul", kind: "llm", displayName: "Old", inputModalities: ["text"], outputModalities: ["text"] },
    artifacts: ["model:v1.gguf", "config.json", "Config.json"].map((filename, i) => ({
      ...{ filename, expectedSizeBytes: 1, sha256: "a".repeat(64), role: i === 0 ? "primary" : "supplementary" }
    }))
  }
  const l = await newTestLibrary()
  const path = join(l.root.dir, "catalog.d", "nul.json")
  const here = Result.getOrThrow(composeLayers([{ path, data: raw }], [], undefined))
  expect([here.byId("nul")?.artifacts.length, here.diagnostics]).toEqual([3, []])
  expect(Result.isFailure(decodeStrict(raw))).toBe(true)
  expect(Result.isFailure(userEntryPath(l.root.dir, "nul"))).toBe(true)
})
