// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Catalog entries and model files for the command tests. */
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { writeUserEntry } from "../../src/catalog/user.ts"
import { REPO } from "../fixture.ts"
import { writeMoEGGUF } from "../placement/placementtest.ts"
import { type Cli, run } from "./harness.ts"

interface CatalogEntry {
  readonly artifacts: ReadonlyArray<{
    readonly role: string
    readonly filename: string
    readonly expectedSizeBytes: number
  }>
}

const entry = (id: string): CatalogEntry =>
  JSON.parse(readFileSync(join(REPO, "assets/catalog/llm", `${id}.json`), "utf8")) as CatalogEntry

/** The primary file of a built-in chat model. */
export const catalogFile = (id: string) => entry(id).artifacts.find((a) => a.role === "primary")!

const llmFile = (root: string, name: string) => {
  mkdirSync(join(root, "models", "llm"), { recursive: true, mode: 0o700 })
  return join(root, "models", "llm", name)
}

/** The built-in model's weights in the root: a header, sparse to the catalog's size. */
export const installWeights = (root: string, id: string) => {
  const file = catalogFile(id)
  writeMoEGGUF(llmFile(root, file.filename), file.expectedSizeBytes)
}

/** A user catalog chat model whose one file holds content, installed; the file's path. Two may name one file. */
export const tinyChat = async (
  root: string,
  id: string,
  content = "GGUF",
  filename = `${id}.gguf`
): Promise<string> => {
  await run(
    writeUserEntry(root, {
      ...entry("qwen3.5-4b-q4_k_m"),
      ...{ modelId: id, displayName: id, capabilities: ["text-generation"] },
      artifacts: [
        {
          ...{ filename, sourcePath: filename, role: "primary", expectedSizeBytes: content.length },
          sha256: createHash("sha256").update(content).digest("hex")
        }
      ]
    })
  )
  const path = llmFile(root, filename)
  writeFileSync(path, content, { mode: 0o600 })
  return path
}

/** Selects these chat models in the saved configuration, the last of them active. */
export const selectChat = (cli: Cli, ...ids: Array<string>) =>
  cli.store((st) =>
    Effect.gen(function* () {
      const cfg = yield* st.loadConfig()
      cfg.selected["llm"] = ids
      cfg.active["llm"] = ids.at(-1) ?? ""
      yield* st.saveConfig(cfg)
    })
  )
