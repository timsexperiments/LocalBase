// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/conf: declarative_test.go (the TS golden), defaults_test.go and document_fuzz_test.go's
 * seeds.
 */
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { defaultConfig } from "../../src/conf/conf.ts"
import { compose, document, parseDocument, planChanges, render } from "../../src/conf/declarative.ts"
import { type Config, emptyConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { cleanUpAfterAll, run, tempDir } from "../store/helpers.ts"
import { REPO } from "../fixture.ts"

cleanUpAfterAll()

const cat = builtInCatalog()

interface Settled {
  readonly ok?: unknown
  readonly error?: string
}

interface Golden {
  readonly base: string
  readonly cases: ReadonlyArray<{
    readonly name: string
    readonly doc: string
    readonly error?: string | null
    readonly configuration?: unknown
    readonly plan: Settled
    readonly planPending: Settled
    readonly planFresh: Settled
    readonly rendered: string
  }>
}

const golden: Golden = JSON.parse(readFileSync(join(REPO, "internal/conf/testdata/declarative.json"), "utf8"))

const parsed = (text: string): Config => {
  const r = parseDocument(text, cat)
  if (Result.isFailure(r)) throw new Error(r.failure.message)
  return r.success
}

/** The value as JSON reads it back, so key order and undefined don't matter. */
const json = (v: unknown): unknown => JSON.parse(JSON.stringify(v))

describe("TestDeclarativeGolden", () => {
  test("the golden decoded", () => {
    expect(golden.cases.length).toBeGreaterThanOrEqual(50)
    expect(golden.cases[1]?.plan.ok).toBeDefined()
  })

  // The saved configuration the plans compare with: the one TS rendered.
  const current = compose({ ...emptyConfig(), root: "/r" }, parsed(golden.base))

  test("the base renders as TS rendered it", () => {
    expect(render(current)).toBe(golden.base)
  })

  const plan = (cur: Config | undefined, desired: Config, pending: boolean, want: Settled) => {
    const p = planChanges(cur, desired, pending, cat)
    if (typeof want.error === "string") {
      expect(Result.isFailure(p) ? p.failure.message : "succeeded").toBe(want.error)
    } else {
      expect(Result.isSuccess(p) ? json(p.success) : p.failure.message).toEqual(want.ok)
    }
  }

  test.each(golden.cases.map((c) => [c.name, c] as const))("%s", (_, c) => {
    const desired = parseDocument(c.doc, cat)
    if (typeof c.error === "string") {
      expect(Result.isFailure(desired) ? desired.failure.message : "parsed").toBe(c.error)
      return
    }
    if (Result.isFailure(desired)) throw new Error(desired.failure.message)
    expect(json(document(desired.success))).toEqual(c.configuration)
    plan(current, desired.success, false, c.plan)
    plan(current, desired.success, true, c.planPending)
    plan(undefined, desired.success, false, c.planFresh)
    expect(render(desired.success)).toBe(c.rendered)
  })
})

describe("TestDefaultLLMModelsDocument", () => {
  const base = defaultConfig("/r", 64, cat)
  base.selected["llm"] = ["qwen3.6-35b-a3b-iq4_nl_xl", "qwen3.5-4b-q4_k_m", "clef-flash-q4_k_m"]
  base.active["llm"] = "qwen3.6-35b-a3b-iq4_nl_xl"
  const plain = render(base)
  const withList = (list: string) =>
    plain.replace(`activeVideoModel = ""`, `activeVideoModel = ""\ndefaultLlmModels = ${list}`)

  test("a list parses, composes, renders and plans", () => {
    expect(plain).not.toContain("defaultLlmModels")
    const doc = withList(`["qwen3.6-35b-a3b-iq4_nl_xl","qwen3.5-4b-q4_k_m"]`)
    expect(doc).not.toBe(plain)
    const desired = parsed(doc)
    expect(desired.defaultLlms).toEqual(["qwen3.6-35b-a3b-iq4_nl_xl", "qwen3.5-4b-q4_k_m"])
    const next = compose(base, desired)
    expect(render(next)).toBe(doc)
    const p = planChanges(base, desired, false, cat)
    if (Result.isFailure(p)) throw p.failure
    expect(p.success.changes.map((c) => [c.path, c.activation])).toEqual([["models.defaultLlmModels", "hot"]])
    // Removing the key clears the list.
    const removal = planChanges(next, base, false, cat)
    if (Result.isFailure(removal)) throw removal.failure
    expect(removal.success.changes.length).toBe(1)
    expect(removal.success.changes[0]?.after).toBeNull()
  })

  test.each([
    [`["qwen3.6-35b-a3b-iq4_nl_xl","qwen3.8-27b-q4_k_m"]`, "must also be present in selectedLlmModels"],
    [`["qwen3.6-35b-a3b-iq4_nl_xl","clef-flash-q4_k_m"]`, "must name a chat model"],
    [`["qwen3.5-4b-q4_k_m","qwen3.5-4b-q4_k_m"]`, "must not contain duplicates"],
    [`["qwen3.5-4b-q4_k_m"]`, "a single default must equal activeLlmModel"],
    ["[]", "non-empty array"]
  ])("%s is refused", (list, want) => {
    const r = parseDocument(withList(list), cat)
    expect(Result.isFailure(r) ? r.failure.message : "parsed").toContain(want)
  })

  test("one entry equal to the active model is the active model alone", () => {
    expect(parsed(withList(`["qwen3.6-35b-a3b-iq4_nl_xl"]`)).defaultLlms).toBeUndefined()
  })
})

test("TestDefaultLLMsStored", async () => {
  const st = await run(Store.open(join(tempDir(), "local-base.db")))
  try {
    const c = defaultConfig("/r", 64, cat)
    c.selected["llm"] = ["qwen3.6-35b-a3b-iq4_nl_xl", "qwen3.5-4b-q4_k_m"]
    c.defaultLlms = ["qwen3.6-35b-a3b-iq4_nl_xl", "qwen3.5-4b-q4_k_m"]
    await run(st.saveConfig(c))
    const got = await run(st.loadConfig())
    expect(got.defaultLlms).toEqual(c.defaultLlms)
    // Disabling a default drops it; one left is the active model alone.
    got.selected["llm"] = ["qwen3.5-4b-q4_k_m"]
    await run(st.saveConfig(got))
    expect((await run(st.loadConfig())).defaultLlms).toBeUndefined()
  } finally {
    await run(st.close)
  }
})

// FuzzParseDocument's seeds: a document a person edits never throws.
test.each([
  "",
  "a = 1",
  "[gateway]\nport = 1\n",
  "[[x]]\n[[x]]\n",
  'key = "\\u0000"',
  "[a.b.c]\nd = [1, [2, [3]]]\n",
  "= 1",
  "[",
  "a = {b = {c = 1}}"
])("FuzzParseDocument seed %p", (seed) => {
  expect(Result.isFailure(parseDocument(seed, cat))).toBe(true)
})
