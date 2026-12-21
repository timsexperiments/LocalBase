// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The template engine against Go's html/template: each case in testdata/template-cases.json
 * (written by testdata/gen-cases.ts) rendered here and by Go (testdata/template-go.json, written by
 * testdata/gotemplate), byte for byte. The page cases run the real templates with stand-in functions.
 */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Templates, type TemplateFunc } from "../../src/web/template/exec.ts"
import { CSS, HTML, HTMLAttr, JS, JSStr, Srcset, URL, sprintf } from "../../src/web/template/values.ts"
import { REPO } from "../fixture.ts"

type File = { name: string; text: string } | { repo: string }
interface Case {
  readonly name: string
  readonly files: ReadonlyArray<File>
  readonly exec: string
  readonly data: unknown
}
interface GoResult {
  readonly name: string
  readonly out: string
  readonly error?: boolean
}

const dir = join(import.meta.dir, "testdata")
const cases: Array<Case> = JSON.parse(readFileSync(join(dir, "template-cases.json"), "utf8"))
const want: Array<GoResult> = JSON.parse(readFileSync(join(dir, "template-go.json"), "utf8"))

const typed: Record<string, (s: string) => unknown> = {
  $html: HTML,
  $js: JS,
  $url: URL,
  $attr: HTMLAttr,
  $css: CSS,
  $jsstr: JSStr,
  $srcset: Srcset
}

const convert = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(convert)
  if (typeof v === "object" && v !== null) {
    const keys = Object.keys(v)
    const make = keys.length === 1 ? typed[keys[0] as string] : undefined
    if (make !== undefined) return make(String((v as Record<string, unknown>)[keys[0] as string]))
    return Object.fromEntries(Object.entries(v).map(([k, e]) => [k, convert(e)]))
  }
  return v
}

const stubs: Record<string, TemplateFunc> = {
  gaugeSegments: () => [{ X: 1, Y: 2, W: 3, H: 4, Kind: "free" }],
  themeColor: (scheme: string) => "#" + scheme,
  asset: (name: string) => `/app/assets/${name}?v=0`,
  gb: (b: number) => `${b} GB`,
  size: (b: number) => `${b} B`,
  capability: (id: string) => "cap " + id,
  num: (n: number) => String(n),
  gib: (b: number) => `${b} GiB`,
  seconds: (ms: number) => ms / 1000,
  list: (...v: Array<string>) => v,
  dict: (...kv: Array<unknown>) => {
    const m: Record<string, unknown> = {}
    for (let i = 0; i + 1 < kv.length; i += 2) m[String(kv[i])] = kv[i + 1]
    return m
  },
  section: () => "more",
  lower: (s: string) => s.toLowerCase(),
  canAdmin: () => false,
  initial: () => "A",
  firstWords: (t: string) => t,
  studioName: (tool: string) => "Tool " + tool,
  uses: () => "uses",
  mayDetail: () => "detail",
  aboutGib: () => "about",
  pct: () => "50"
}

const sources = (c: Case) =>
  c.files.map((f) =>
    "repo" in f
      ? { name: f.repo, text: readFileSync(join(REPO, "internal/web/templates", f.repo), "utf8") }
      : { name: f.name, text: f.text }
  )

describe("templates render as Go's html/template does", () => {
  test("every case has Go's answer", () => {
    expect(want.map((w) => w.name)).toEqual(cases.map((c) => c.name))
  })
  for (const [i, c] of cases.entries()) {
    const w = want[i] as GoResult
    test(c.name, () => {
      const set = new Templates(sources(c), stubs)
      const got = set.execute(c.exec, convert(c.data))
      if (w.error === true) {
        // Go refused to run it (a type its reflection rejects): nothing to compare.
        return
      }
      if (!got.ok) throw new Error(got.error)
      expect(got.out).toBe(w.out)
    })
  }
})

describe("sprintf", () => {
  test("rounds a tie to even, as strconv does", () => {
    expect(sprintf("%.1f %.1f %.0f %.0f %.2f", [0.25, 1.25, 2.5, 3.5, 1.005])).toBe("0.2 1.2 2 4 1.00")
  })
})
