// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/catalog: former_test.go, former_refused_test.go (after TS
 * src/catalog/former-adoption.test.ts), and the user entry helpers.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { builtInEntries } from "../../src/catalog/builtin.ts"
import type { Catalog } from "../../src/catalog/catalog.ts"
import { loadRoot } from "../../src/catalog/feed.ts"
import { builtInIds } from "../../src/catalog/feed.ts"
import {
  adoptFormerEntries,
  FORMER_ENTRY_HINT,
  formerAdoptionLogPath,
  formerData,
  formerEntry,
  formerIds,
  missingFormerIds,
  usesReferenceMeasurements
} from "../../src/catalog/former.ts"
import type { Spec } from "../../src/catalog/spec.ts"
import { removeUserEntry, userEntryPath, writeUserEntry } from "../../src/catalog/user.ts"
import { layers, run, tempDir, value } from "./helpers.ts"

const installedFormer = "qwen2.5-coder-1.5b-instruct-q4_k_m"
const selectedFormer = "mistral-nemo-12b-instruct-q4_k_m" // measured
const unusedFormer = "gemma-3-27b-it-q4_k_m"
const promotedId = "qwen3.6-35b-a3b-iq4_nl_xl" // added from Hugging Face before it joined the catalog

const env = { LOCALBASE_CATALOG_FEED_URL: "off" }

const sparseInstall = (root: string, s: Spec) => {
  const dir = join(root, "models", s.kind)
  fs.mkdirSync(dir, { recursive: true })
  for (const a of s.artifacts) {
    const fd = fs.openSync(join(dir, a.filename), "w")
    fs.ftruncateSync(fd, a.expectedSizeBytes)
    fs.closeSync(fd)
  }
}

const loadIn = (root: string): Promise<Catalog> => value(loadRoot(root), env)
const former = (id: string): Spec => {
  const s = formerEntry(id)
  if (s === undefined) throw new Error(`no former entry ${id}`)
  return s
}

describe("former entries", () => {
  test("TestFormerIndex", () => {
    const built = layers("")
    expect(formerIds().length).toBeGreaterThan(0)
    for (const id of formerIds()) expect(built.byId(id)).toBeUndefined()
  })

  test("TestFormerEntriesStayOutOfNewInstalls", async () => {
    const root = tempDir()
    const c = await loadIn(root)
    expect(c.byId(installedFormer)).toBeUndefined()
    expect(c.byId(unusedFormer)).toBeUndefined()
    expect(fs.existsSync(join(root, "catalog.d"))).toBe(false)
  })

  test("TestInstalledFormerEntryBecomesUserEntry", async () => {
    const root = tempDir()
    sparseInstall(root, former(installedFormer))
    const c = await loadIn(root)
    const kept = c.byId(installedFormer)
    expect(kept).toBeDefined()
    expect(c.byId(unusedFormer)).toBeUndefined()
    expect([kept?.trust, kept?.origin, kept?.tier]).toEqual(["user", "user", "user"])
    expect(kept?.notes).toStartWith(FORMER_ENTRY_HINT)
    // The file is the shipped data, except for the hint in front of its notes.
    const path = join(root, "catalog.d", installedFormer + ".json")
    const text = fs.readFileSync(path, "utf8")
    const file = JSON.parse(text)
    const data = formerData(installedFormer)!
    expect(JSON.stringify({ ...file, notes: data["notes"] })).toBe(JSON.stringify(data))
    expect(text).toBe(JSON.stringify(file, null, 2) + "\n")
    expect((fs.statSync(path).mode & 0o777).toString(8)).toBe("600")
    expect(await value(adoptFormerEntries(root, []))).toEqual([])
  })

  test("TestKeptEntryKeepsMeasurementsUntilModified", async () => {
    const root = tempDir()
    sparseInstall(root, former(selectedFormer))
    expect(usesReferenceMeasurements((await loadIn(root)).byId(selectedFormer)!)).toBe(true)
    const path = join(root, "catalog.d", selectedFormer + ".json")
    const v = JSON.parse(fs.readFileSync(path, "utf8"))
    v.contextWindowTokens = 4096
    fs.writeFileSync(path, JSON.stringify(v))
    expect(usesReferenceMeasurements((await loadIn(root)).byId(selectedFormer)!)).toBe(false)
  })

  test("TestUserPatchOfFormerEntryAppliesOnTop", async () => {
    const root = tempDir()
    sparseInstall(root, former(installedFormer))
    fs.mkdirSync(join(root, "catalog.d"), { recursive: true })
    fs.writeFileSync(
      join(root, "catalog.d", installedFormer + ".json"),
      `{"modelId":"${installedFormer}","displayName":"My coder"}`
    )
    const kept = (await loadIn(root)).byId(installedFormer)
    expect(kept?.displayName).toBe("My coder")
    expect(kept?.artifacts.length).toBe(former(installedFormer).artifacts.length)
  })

  test("TestRemovedKeptEntryIsNotWrittenAgain", async () => {
    const root = tempDir()
    sparseInstall(root, former(installedFormer))
    const c = await loadIn(root)
    const removed = await value(removeUserEntry(root, c, installedFormer))
    expect(removed).toBe(join(root, "catalog.d", installedFormer + ".json"))
    expect((await loadIn(root)).byId(installedFormer)).toBeUndefined()
    expect(fs.readFileSync(formerAdoptionLogPath(root), "utf8")).toContain(installedFormer)
  })

  test("TestReferencedFormerEntriesAreKept", async () => {
    const root = tempDir()
    const ids = missingFormerIds([selectedFormer, "", selectedFormer, "qwen3.5-4b-q4_k_m"], () => false)
    expect(await value(adoptFormerEntries(root, ids))).toEqual([selectedFormer])
    expect((await loadIn(root)).byId(selectedFormer)).toBeDefined()
  })

  /** A complete user spec for the promoted id that pins the built-in's files, with its own description. */
  const addedBeforeBuiltIn = (edit: (m: Record<string, unknown>) => void) => {
    const m: Record<string, unknown> = structuredClone({ ...builtInEntries().find((e) => e["modelId"] === promotedId) })
    m["catch"] = "Added from Hugging Face."
    m["notes"] = "My entry."
    edit(m)
    return JSON.stringify(m, null, 2)
  }

  test("TestUserFileThatPinsBuiltInFilesIsSetAside", async () => {
    const root = tempDir()
    fs.mkdirSync(join(root, "catalog.d"))
    const path = join(root, "catalog.d", promotedId + ".json")
    fs.writeFileSync(
      path,
      addedBeforeBuiltIn((m) => {
        m["source"] = String(m["source"]) + "/" // trailing slashes do not matter
      })
    )
    const s = (await loadIn(root)).byId(promotedId)!
    expect([s.trust, s.tier, s.patchedFields, s.catch]).toEqual([
      "qualified",
      "built-in",
      [],
      layers("").byId(promotedId)!.catch
    ])
    expect(fs.existsSync(path)).toBe(true)
  })

  test("TestUserFileThatPinsOtherFilesStaysAPatch", async () => {
    const root = tempDir()
    fs.mkdirSync(join(root, "catalog.d"))
    fs.writeFileSync(
      join(root, "catalog.d", promotedId + ".json"),
      addedBeforeBuiltIn((m) => {
        const arts = m["artifacts"] as Array<Record<string, unknown>> // a data file's artifacts
        arts[0]!["sha256"] = "b".repeat(64)
      })
    )
    const s = (await loadIn(root)).byId(promotedId)!
    expect([s.trust, s.tier, s.catch]).toEqual(["modified", "user", "Added from Hugging Face."])
    expect(s.patchedFields).toEqual(["artifacts", "catch", "notes"])
  })

  test("TestFeedIgnoresFormerIDs", () => {
    expect(builtInIds().has(installedFormer)).toBe(true)
    expect(builtInIds().has("qwen3.5-4b-q4_k_m")).toBe(true)
  })

  test("TestAdoptionRefusalIsLogged", async () => {
    const root = tempDir()
    const path = Result.getOrThrow(userEntryPath(root, selectedFormer))
    fs.mkdirSync(join(root, "catalog.d"))
    const target = join(tempDir(), "not-yet")
    fs.symlinkSync(target, path)
    const { value: got, logs } = await run(adoptFormerEntries(root, [selectedFormer]))
    expect(got).toEqual([])
    const refused = logs.filter((l) => l.annotations["event"] === "root.write-refused")
    expect(refused.length).toBe(1)
    expect(JSON.stringify(refused[0])).toContain("symbolic link")
    expect(fs.existsSync(target)).toBe(false)
  })
})

describe("user entries", () => {
  test("userEntryPath refuses unsafe ids", () => {
    expect(Result.isSuccess(userEntryPath("/r", "a.b-c_d"))).toBe(true)
    for (const id of ["../x", ".hidden", "a/b", "a..b", ""]) {
      const r = userEntryPath("/r", id)
      expect(Result.isFailure(r) && r.failure.message).toBe(`"${id}.json" is not a safe catalog file name`)
    }
  })

  test("writeUserEntry writes an indented, private, valid entry; removeUserEntry removes it", async () => {
    const root = tempDir()
    const spec = { ...builtInEntries()[0], modelId: "mine", notes: "<mine>" }
    const { path, spec: decoded } = await value(writeUserEntry(root, spec))
    expect(path).toBe(join(root, "catalog.d", "mine.json"))
    expect(decoded.modelId).toBe("mine")
    expect(fs.readFileSync(path, "utf8")).toBe(JSON.stringify(spec, null, 2) + "\n")
    expect((fs.statSync(path).mode & 0o777).toString(8)).toBe("600")
    const c = await loadIn(root)
    expect(c.byId("mine")?.trust).toBe("user")
    expect(await value(removeUserEntry(root, c, "mine"))).toBe(path)
    expect(fs.existsSync(path)).toBe(false)
    expect(await value(removeUserEntry(root, c, "mine"))).toBe(path) // still listed: as Go, a missing file is fine
    expect(await value(removeUserEntry(root, await loadIn(root), "mine"))).toBe("")
    const bad = await Effect.runPromise(Effect.flip(writeUserEntry(root, { modelId: "x" })))
    expect(bad._tag).toBe("SpecDecodeError")
  })

  test("removeUserEntry removes a skipped file named after the model", async () => {
    const root = tempDir()
    fs.mkdirSync(join(root, "catalog.d"))
    const path = join(root, "catalog.d", "broken.json")
    fs.writeFileSync(path, "{")
    const c = await loadIn(root)
    expect(await value(removeUserEntry(root, c, "broken"))).toBe(path)
  })
})
