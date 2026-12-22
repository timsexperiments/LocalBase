// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A feed entry may not take another model's file. */
import { expect, test } from "bun:test"
import type { Catalog } from "../../src/catalog/catalog.ts"
import type { Artifact } from "../../src/catalog/spec.ts"
import { layers } from "./helpers.ts"

/** A feed entry for a model whose main file has this name and checksum, and other files these names. */
const communityEntry = (id: string, kind: string, filename: string, sha: string, ...others: Array<string>) => ({
  modelId: id,
  displayName: id,
  kind,
  provider: "Community",
  family: "Test",
  version: "test",
  size: "tiny",
  quant: "Q8_0",
  storageGb: 0.01,
  source: "https://huggingface.co/community/tiny",
  repositoryRevision: "b".repeat(40),
  artifacts: [
    { sourcePath: filename, filename, expectedSizeBytes: 4096, sha256: sha, role: "primary" },
    ...others.map((o) => ({
      sourcePath: o,
      filename: o,
      expectedSizeBytes: 4096,
      sha256: "e".repeat(64),
      role: "supplementary"
    }))
  ],
  inputModalities: ["audio"],
  outputModalities: ["text"],
  capabilities: ["speech-to-text"],
  commercialStatus: "open",
  catch: "Community entry.",
  notes: "From the test feed."
})

const loadFeed = (...entries: Array<unknown>) => layers("", { url: "feed", entries, annotations: [] })

/** A built-in speech model, to collide with. */
const builtInFile = (): { readonly kind: string; readonly a: Artifact } => {
  const s = layers("").models.find((m) => m.kind === "stt")
  if (s === undefined || s.artifacts[0] === undefined) throw new Error("no built-in speech model")
  return { kind: s.kind, a: s.artifacts[0] }
}

const refusedForItsFile = (c: Catalog, id: string) =>
  c.byId(id) === undefined && c.diagnostics.some((d) => d.modelId === id && d.message.includes("file"))

const c64 = "c".repeat(64)

test("a community entry cannot take a built-in model's file", () => {
  const { kind, a } = builtInFile()
  const c = loadFeed(
    communityEntry("takes-the-file", kind, a.filename, c64),
    communityEntry("in-another-case", kind, a.filename.toUpperCase(), c64),
    communityEntry("its-own-file", kind, "ggml-community-own.bin", c64)
  )
  expect(refusedForItsFile(c, "takes-the-file")).toBe(true)
  expect(refusedForItsFile(c, "in-another-case")).toBe(true)
  expect(c.byId("its-own-file")).toBeDefined()
  const d = c.diagnostics.find((x) => x.modelId === "takes-the-file")
  expect(d).toMatchObject({ tier: "remote", path: "feed#models[0]" })
  expect(d?.message).toMatch(/^Skipped: its file ".*" would replace the one .* uses\.$/)
})

test("a community entry may share a file that is the same", () => {
  const { kind, a } = builtInFile()
  expect(loadFeed(communityEntry("same-bytes", kind, a.filename, a.sha256)).byId("same-bytes")).toBeDefined()
})

test("a file name in another kind is another file", () => {
  const { a } = builtInFile()
  expect(refusedForItsFile(loadFeed(communityEntry("other-kind", "tts", a.filename, c64)), "other-kind")).toBe(false)
})

test("two community entries cannot share a name", () => {
  const c = loadFeed(
    communityEntry("first", "stt", "ggml-shared-name.bin", c64),
    communityEntry("second", "stt", "ggml-shared-name.bin", "d".repeat(64))
  )
  expect(c.byId("first")).toBeDefined()
  expect(refusedForItsFile(c, "second")).toBe(true)
})

test("an entry with no checksum is not the same file", () => {
  const { kind, a } = builtInFile()
  expect(loadFeed(communityEntry("no-sum", kind, a.filename, "")).byId("no-sum")).toBeUndefined()
})

test("every file of an entry is looked at", () => {
  const { kind, a } = builtInFile()
  const c = loadFeed(
    communityEntry("second-file-taken", kind, "ggml-community-main.bin", c64, a.filename),
    communityEntry("second-file-free", kind, "ggml-community-other.bin", c64, "ggml-community-extra.bin")
  )
  expect(refusedForItsFile(c, "second-file-taken")).toBe(true)
  expect(c.byId("second-file-free")).toBeDefined()
})

test("a refused entry claims nothing", () => {
  const { kind, a } = builtInFile()
  const c = loadFeed(
    communityEntry("refused", kind, "ggml-community-free.bin", c64, a.filename),
    communityEntry("next", kind, "ggml-community-free.bin", "d".repeat(64))
  )
  expect(c.byId("next")).toBeDefined()
})

test("two entries with no checksum are not the same file", () => {
  const c = loadFeed(
    communityEntry("first", "stt", "ggml-shared-name.bin", ""),
    communityEntry("second", "stt", "ggml-shared-name.bin", "")
  )
  expect(c.byId("first")).toBeDefined()
  expect(refusedForItsFile(c, "second")).toBe(true)
})

test("a refused entry is gone from the list", () => {
  const { kind, a } = builtInFile()
  const c = loadFeed(communityEntry("takes-the-file", kind, a.filename, c64))
  expect(c.models.some((s) => s.modelId === "takes-the-file")).toBe(false)
})

test("remote entries: unusable, unknown fields, duplicates, invalid", () => {
  const ok = communityEntry("ok", "stt", "ggml-ok.bin", c64)
  const c = loadFeed([1], { modelId: 7 }, { ...ok, extra: 1 }, ok, ok, {
    ...communityEntry("bad", "stt", "ggml-bad.bin", c64),
    storageGb: "x"
  })
  expect(c.diagnostics.map((d) => [d.path, d.modelId, d.message])).toEqual([
    ["feed#models[0]", "", "The file must contain one JSON object (a model spec)."],
    ["feed#models[1]", "", 'The entry needs a non-empty "modelId".'],
    ["feed#models[2]", "ok", "Unknown field(s): extra."],
    ["feed#models[4]", "ok", 'Duplicate entry for "ok"; feed#models[3] wins.'],
    ["feed#models[5]", "bad", "The entry is invalid: storageGb: Expected number"]
  ])
  expect(c.byId("ok")?.trust).toBe("community")
})
