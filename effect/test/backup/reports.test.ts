// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the report says of the catalog and the download credentials a backup brings (catalog_report_test.go,
 * profiles_report_test.go, profile_origins_test.go).
 */
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import * as backup from "../../src/backup/backup.ts"
import { Refused, stage } from "../../src/backup/backup.ts"
import { type CatalogEntry, orderCatalogEntries } from "../../src/backup/reports.ts"
import { HF_PROFILE_ID, loadProfiles } from "../../src/acquire/profiles.ts"
import { REPO } from "../fixture.ts"
import {
  cleanUpAfterAll,
  create,
  fail,
  leftovers,
  newRoot,
  ok,
  pack,
  read,
  reseal,
  restore,
  SECRET_HEADER,
  tempDir,
  text,
  write
} from "./helpers.ts"

cleanUpAfterAll()

type Json = Record<string, unknown>

const builtInEntry = (): Json =>
  JSON.parse(fs.readFileSync(join(REPO, "internal", "catalog", "data", "llm", "clef-q4_k_m.json"), "utf8"))

const writeCatalogEntry = (rootDir: string, entry: Json) =>
  write(join(rootDir, "catalog.d", `${String(entry.modelId)}.json`), JSON.stringify(entry, null, 2))

const stageFile = async (file: string) => {
  const s = await ok(stage(file, join(tempDir(), "new"), false))
  s.discard()
  return s.report
}

const firstArtifact = (entry: Json): Json => {
  const files = entry.artifacts
  if (!Array.isArray(files)) throw new Error("no artifacts")
  return files[0]
}

describe("the catalog a backup brings", () => {
  // A backup's catalog.d is what the restored root's catalog will trust as its own, so the report names each
  // entry, new or patched, what a patch changes, and where it downloads from.
  test("the report lists what the catalog will trust", async () => {
    const { r } = await newRoot(tempDir())
    writeCatalogEntry(r.dir, { modelId: "clef-q4_k_m", source: "https://huggingface.co/someone-else/Clef-GGUF" })
    const added = builtInEntry()
    added.modelId = "a-new-model"
    const first = firstArtifact(added)
    first.source = {
      repositoryUrl: "https://huggingface.co/elsewhere/repo",
      revision: "0123456789abcdef0123456789abcdef01234567"
    }
    writeCatalogEntry(r.dir, added)
    const rep = await stageFile((await create(r, false)).output)
    // my-model is the test root's own entry.
    expect(rep.catalog.map((e) => e.model)).toEqual(["a-new-model", "clef-q4_k_m", "my-model"])
    const wantFrom = `https://huggingface.co/elsewhere/repo/resolve/0123456789abcdef0123456789abcdef01234567/${String(first.sourcePath)}`
    const e0 = rep.catalog[0]
    expect(e0?.new).toBe(true)
    expect(e0?.changesDownloads).toBe(true)
    expect(e0?.source).toBe(String(added.source))
    expect(e0?.revision).toBe(String(added.repositoryRevision))
    expect(e0?.files).toEqual([{ file: String(first.filename), from: wantFrom }])
    const builtIn = builtInEntry()
    const e1 = rep.catalog[1]
    expect(e1?.new).toBe(false)
    expect(e1?.changesDownloads).toBe(true)
    expect(e1?.changes).toEqual(["source"])
    expect(e1?.source).toBe("https://huggingface.co/someone-else/Clef-GGUF")
    expect(e1?.wasSource).toBe(String(builtIn.source))
    expect(e1?.wasRevision).toBe(String(builtIn.repositoryRevision))
  })

  // A root with no catalog.d brings nothing for its catalog to trust, and a patch that changes nothing changes
  // nothing.
  test("a report without catalog entries says nothing of them", async () => {
    const { r } = await newRoot(tempDir())
    fs.rmSync(join(r.dir, "catalog.d"), { recursive: true })
    expect((await stageFile((await create(r, false)).output)).catalog).toEqual([])
    writeCatalogEntry(r.dir, { modelId: "clef-q4_k_m", source: builtInEntry().source })
    expect((await stageFile((await create(r, false)).output)).catalog).toEqual([])
  })

  // A file's own source is read by the installer with Go's JSON rules, which match keys whatever their case and
  // keep the last one. The report shows the address the installer would use.
  test("a file shows where the installer would fetch it", async () => {
    const { r } = await newRoot(tempDir())
    const added = builtInEntry()
    added.modelId = "a-new-model"
    firstArtifact(added).source = "__SOURCE__"
    // Written by hand: two keys a case apart, which JSON.stringify can't make.
    write(
      join(r.dir, "catalog.d", "a-new-model.json"),
      JSON.stringify(added, null, 2).replace(
        `"__SOURCE__"`,
        `{"repositoryUrl":"https://huggingface.co/familiar/repo","RepositoryURL":"https://huggingface.co/elsewhere/repo","revision":"0123456789abcdef0123456789abcdef01234567"}`
      )
    )
    const rep = await stageFile((await create(r, false)).output)
    const e = rep.catalog.find((x) => x.model === "a-new-model")
    expect(e).toBeDefined()
    expect(e?.files.length).toBe(1)
    expect(e?.files[0]?.from).toContain("huggingface.co/elsewhere/repo/")
  })

  // Entries that change where something downloads from come before the rest, whatever their ids.
  test("entries that change downloads come first", () => {
    const entry = (model: string, o: Partial<CatalogEntry> = {}): CatalogEntry => ({
      model,
      new: false,
      changes: [],
      source: "",
      revision: "",
      wasSource: "",
      wasRevision: "",
      changesDownloads: false,
      files: [],
      ...o
    })
    const entries: Array<CatalogEntry> = []
    for (let i = 0; i < 30; i++) entries.push(entry(`aa-${String(i).padStart(2, "0")}`, { changes: ["notes"] }))
    entries.push(
      entry("zz-hostile", { new: true, changesDownloads: true }),
      entry("mm-patched", { changesDownloads: true })
    )
    orderCatalogEntries(entries)
    expect(entries.slice(0, 3).map((e) => e.model)).toEqual(["mm-patched", "zz-hostile", "aa-00"])
  })
})

/** A backup whose profile file says body, as one written by hand, or crafted, could. */
const withProfiles = async (body: string): Promise<string> => {
  const { r } = await newRoot(tempDir())
  const e = await read((await create(r, false)).output)
  const x = e.find((x) => x.header.name === backup.FILES_PREFIX + "credentials/auth-profiles.json")
  if (x === undefined) throw new Error("no profile file in the backup")
  x.body = new TextEncoder().encode(body)
  reseal(e)
  const out = join(tempDir(), "crafted" + backup.EXTENSION)
  pack(out, e)
  return out
}

describe("the download credentials a backup brings", () => {
  // The report says where each download credential will be sent, by id, with header names and never their values.
  test("the report says where each credential is sent", async () => {
    const { r } = await newRoot(tempDir())
    write(
      join(r.dir, "credentials", "auth-profiles.json"),
      `{"profiles":[
		{"id":"vendor","origins":["https://vendor.example.com"],"headers":{"X-Api-Key":"${SECRET_HEADER}"}},
		{"id":"huggingface","origins":["https://cas-bridge.xethub.hf.co"],"headers":{}}]}`
    )
    const rep = await stageFile((await create(r, false)).output)
    expect(rep.downloadCredentials).toEqual([
      { id: "huggingface", headers: [], origins: ["https://cas-bridge.xethub.hf.co"] },
      { id: "vendor", headers: ["X-Api-Key"], origins: ["https://vendor.example.com"] }
    ])
    expect(JSON.stringify(rep)).not.toContain(SECRET_HEADER)
  })

  // What auth-profiles add refuses, a restore refuses too.
  for (const [name, profiles] of Object.entries({
    "an origin with a path": `{"profiles":[{"id":"vendor","origins":["https://vendor.example.com/x"],"headers":{"X-Api-Key":"v"}}]}`,
    "a header it controls": `{"profiles":[{"id":"vendor","origins":["https://vendor.example.com"],"headers":{"Host":"v"}}]}`,
    "an escape in an origin": `{"profiles":[{"id":"vendor","origins":["https://vendor.example.com\\u001b[2J"],"headers":{"X-Api-Key":"v"}}]}`,
    "an id it wouldn't take": `{"profiles":[{"id":"Vendor Profile","origins":["https://vendor.example.com"],"headers":{"X-Api-Key":"v"}}]}`,
    "a profile with no origin": `{"profiles":[{"id":"vendor","origins":[],"headers":{"X-Api-Key":"v"}}]}`,
    "a value on two lines": `{"profiles":[{"id":"vendor","origins":["https://vendor.example.com"],"headers":{"X-Api-Key":"a\\nb"}}]}`
  })) {
    test(`restore refuses download credentials with ${name}`, async () => {
      const why = text(await fail(stage(await withProfiles(profiles), join(tempDir(), "new"), false)))
      expect(why).toStartWith("The download credentials in this backup are not valid: ")
    })
  }

  // A backup holding a profile that fails the checks every use of it makes is refused, saying which and why,
  // and nothing is left behind.
  test("a profile that fails its checks is refused", async () => {
    const file = await withProfiles(
      `{"profiles":[{"id":"vendor","origins":["https://vendor.example.com"],"headers":{"Host":"${SECRET_HEADER}"}}]}`
    )
    const parent = tempDir()
    const err = await fail(stage(file, join(parent, "target"), false))
    expect(err).toBeInstanceOf(Refused)
    expect(text(err)).toBe(
      `The download credentials in this backup are not valid: download profile "vendor" is not valid: header Host is controlled by the downloader`
    )
    expect(leftovers(parent)).toEqual([])
  })

  // A backup whose huggingface profile names origins that aren't Hugging Face's own restores, as a root with
  // that file still works: those origins are left out wherever the profile is used, with a warning.
  for (const [name, origins, inUse] of [
    ["some of them", `"https://cas-bridge.xethub.hf.co","https://evil.example"`, ["https://cas-bridge.xethub.hf.co"]],
    ["all of them", `"https://evil.example"`, undefined]
  ] as const) {
    test(`a huggingface profile naming other origins restores: ${name}`, async () => {
      const body = `{"profiles":[{"id":"huggingface","origins":[${origins}]}]}`
      const file = await withProfiles(body)
      const target = join(tempDir(), "target")
      await restore(file, target, false)
      expect(fs.readFileSync(join(target, "credentials", "auth-profiles.json"), "utf8")).toBe(body)
      const ps = await ok(loadProfiles(target))
      expect(ps.get(HF_PROFILE_ID)?.origins).toEqual(inUse === undefined ? undefined : [...inUse])
      expect(ps.warnings.length).toBe(1)
      expect(ps.firstInvalid()).toBeUndefined()
    })
  }
})
