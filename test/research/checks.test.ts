// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Effect } from "effect"
import { expect, test } from "bun:test"
import { AskError, askObject, type Model, objectIn, type Question, room } from "../../src/research/ask.ts"
import {
  checkedText,
  citations,
  claimLine,
  namesIn,
  numbersGiven,
  numbersIn,
  numbersKnown,
  quoted,
  sentences
} from "../../src/research/checks.ts"
import { passages } from "../../src/research/passages.ts"
import { noteLine } from "../../src/research/steps.ts"
import { fingerprint, repeats } from "../../src/research/copies.ts"
import { pageKey, siteOf } from "../../src/websearch/address.ts"
import { plain } from "../../src/websearch/words.ts"

const PAGE = plain(
  "The ferry “Astrid” carries 1,200 people.\nIt left on 3 May 2025 — late, as ever. Fares: €15.50 or 150 kr."
)

test.each([
  ['the ferry "astrid" carries 1,200 people', "The ferry “Astrid” carries 1,200 people"],
  ["It left on 3 May 2025 - late", "It left on 3 May 2025 — late"],
  ["people. It left on 3 May", "people. It left on 3 May"],
  ["The ferry … left on 3 May 2025", "left on 3 May 2025"]
])("a quote is the page's own words: %p", (given, want) => expect(quoted(PAGE, given)).toBe(want))

test.each([
  "The ferry Astrid carries 1,300 people",
  "Fares: €15.50 or 15",
  "ferry",
  "",
  "...",
  "The ferry has carried 1,200 people",
  "he ferry Astrid carries"
])("a quote that isn't in the page is no quote: %p", (given) => expect(quoted(PAGE, given)).toBeUndefined())

test("numbers are the same however their digits are grouped", () => {
  expect(numbersIn("1,200 and 1.200 and 1 200 and 3.50 or 3,5 and 007, 12.")).toEqual([
    "1200",
    "1200",
    "1200",
    "3.5",
    "3.5",
    "7",
    "12"
  ])
})

test.each([
  ["by 2024 150 ferries", ["2024", "150"]],
  ["0.125 mg, 0,125 mg and 125 mg", ["0.125", "0.125", "125"]],
  ["12 345 678 and 1.234.567,80", ["12345678", "1234567.8"]],
  ["1234,5 and 2025-05-03", ["1234.5", "2025", "5", "3"]],
  ["100 200 and 24 150", ["100200", "24150"]]
])("the numbers in %p", (text, want) => expect(numbersIn(text)).toEqual(want))

test("a single digit with a unit or a currency is a figure, and one that only counts isn't", () => {
  const known = new Set(numbersGiven("It rose by three percent to £2 billion, or 7 kg."))
  for (const right of [
    "It rose 3%.",
    "£2 billion",
    "7 kg",
    "The 4 sources agree.",
    "Phase 5 ended.",
    "In phase 5 an aide left."
  ])
    expect([right, numbersKnown(right, known)]).toEqual([right, true])
  for (const wrong of [
    "It rose 8%.",
    "It rose 8 percent.",
    "£9 billion",
    "It is 9 billion.",
    "€4",
    "4 €",
    "8 kg",
    "an 8-hour day",
    "上昇は8%",
    "8億",
    "8 m²",
    "8 m2",
    "8 percentage points",
    "8 µg",
    "8 kilometres",
    "8 kilometers",
    "8 kilograms",
    "8 degrees",
    "8 °C",
    "8 lb",
    "8 TWh",
    "8 Jahre",
    "8 jaar",
    "8 heures",
    "8年",
    "8 kr",
    "kr 8"
  ])
    expect([wrong, numbersKnown(wrong, known)]).toEqual([wrong, false])
})

test.each([
  "8m²",
  "8kg",
  "8km",
  "8mg",
  "8pm",
  "8am",
  "8k",
  "8bn",
  "8x",
  "8%",
  "£8k",
  "€8",
  "USD8",
  "x8 m",
  "Rs8",
  "R8",
  "INR 8",
  "ZAR8"
])("a unit without a space still makes a figure: %p", (wrong) => {
  expect(numbersKnown(wrong, new Set(["3"]))).toBe(false)
  expect(numbersKnown(wrong, new Set(["8"]))).toBe(true)
})

test.each([
  ["COP31", "At COP31 they met.", "At COP30 they met.", "31 states met."],
  ["Windows 11", "Windows 11 is out.", "Windows 10 is out.", ""],
  ["Windows 11", "Windows11 is out.", "Windows10 is out.", ""],
  ["the COP31 talks", "The COP 31 talks.", "The COP 30 talks.", ""],
  ["iPhone 17", "The iPhone 17 sells.", "The iPhone 16 sells.", ""],
  ["GPT-4", "GPT‑4 and GPT4 and GPT-4s", "GPT-5", "4 kg"],
  ["H5N1", "h5n1 spreads", "H7N9 spreads", "5 km"],
  ["SARS-CoV-2", "CoV-2", "CoV-1", "2%"],
  ["GPT-3.5", "GPT-3.5", "GPT-3.7", "3.5 kg"],
  ["5G", "a 5G mast", "a 4G mast", "5 kg"],
  ["5 G", "a 5G mast", "a 4G mast", "5 kg"],
  ["5G", "a 5 G mast", "a 4 G mast", ""],
  ["PM 2.5", "PM2.5", "PM2.7", ""],
  ["PM2.5", "PM 2.5", "PM 2.7", ""],
  ["covid-19", "COVID-19", "COVID-18", ""],
  ["the M3 chip", "The M3 is fast.", "The M2 is fast.", "3 m³"],
  ["over 65s", "Over-65s get it.", "Over-60s get it.", ""],
  ["people aged 65 or more", "Over-65s get it.", "Over-60s get it.", ""],
  ["under-18s", "Under-18s can't.", "Under-16s can't.", ""],
  ["the top 10 and type 2", "Top-10 of Type-2.", "Top-20", ""],
  ["a 12 person team", "a 12 person team", "the A12 team", ""],
  ["scope 3 emissions", "Scope-3 emissions", "Scope-2 emissions", ""]
])("digits joined to letters are a name: %p", (source, right, wrong, figure) => {
  const known = new Set(numbersGiven(source))
  expect([right, numbersKnown(right, known)]).toEqual([right, true])
  expect([wrong, numbersKnown(wrong, known)]).toEqual([wrong, false])
  if (figure !== "") expect([figure, numbersKnown(figure, known)]).toEqual([figure, false])
})

test.each([
  ["mid-2026 and pre-1990", ["2026", "1990"]],
  ["FY2026", ["2026"]],
  ["the top-10 and Sub-18 teams", ["10", "18"]],
  ["the 1990s and the 31st", ["1990", "31"]],
  ["約30人がCOP31に", ["30"]],
  ["COP31 500 people", ["500"]],
  ["35x35", ["35", "35"]],
  ["50 t CO2, 12 km2 and CO₂", ["50", "12"]],
  ["EUR100 to CHF20", ["100", "20"]]
])("the figures and names in %p", (text, want) => expect(numbersIn(text)).toEqual(want))

test("a name in a sentence has to be the sources' or the question's, and is no figure beside the question's", () => {
  const asked = { question: new Set([...numbersIn("COP31, 90 m²"), ...namesIn("COP31")]), years: new Set<string>() }
  const given = (s: string) => checkedText(s, new Set([1]), () => new Set(numbersGiven("H5N1 costs £980")), asked)
  for (const kept of [
    "It ended COP31 [1].",
    "H5N1 is here [1].",
    "COP31 cost £980 [1].",
    "For 90 m² at COP31 it is £980 [1]."
  ])
    expect(given(kept)).toBe(kept)
  for (const dropped of [
    "It ended COP30 [1].",
    "H7N9 is here [1].",
    "For 90 m² at COP31 it is so [1].",
    "COP31 cost £970 [1]."
  ])
    expect([dropped, given(dropped)]).toEqual([dropped, ""])
})

test("a claim holds no address, picture or source number of its own", () => {
  expect(claimLine("See ![x](https://a.example/p.png) [the *site*](https://b.example) at www.c.example [3].", 99)).toBe(
    "See x the site at."
  )
})

test.each([
  "(source *1*)",
  "(source_1)",
  "(source|1)",
  "(source <1)",
  "(source ]1[)",
  "(ref: *1, 2*)",
  "[*1*]",
  "(source ]*1*[ , _2_)",
  "([source] #1)",
  "(source (source *1*)1)"
])("markup hides no source number in a claim: %p", (hidden) => {
  const claim = claimLine(`The ferry never sails on time ${hidden}, say harbour staff`, 300)
  const text = checkedText(`${claim} [3].`, new Set([1, 2, 3]), () => new Set())
  expect([claim, citations(text)]).toEqual([claim, [3]])
})

test("a source number that a page leaves open takes nothing from the one after it", () => {
  const claim = claimLine("The ferry never sails on time (source 1†, staff say", 300)
  const text = checkedText(`${claim} [3].`, new Set([1, 2, 3]), () => new Set())
  expect([claim, citations(text)]).toEqual([claim, [3]])
})

test.each([
  ["nach einem Jahr", "1 Jahr"],
  ["in einer Woche", "1 Woche"],
  ["eines Tages, in einen Tag", "1 Tage"],
  ["na één jaar", "1 jaar"],
  ["三年後", "3年"],
  ["两年", "2年"],
  ["三万円", "3万"]
])("a number that is a word in %p is known as a figure", (source, claim) =>
  expect([claim, numbersKnown(claim, new Set(numbersGiven(source)))]).toEqual([claim, true])
)

test("a numeral inside a longer number isn't one of its own", () => {
  expect(numbersGiven("十三年、三十年、二〇二五年、三百人")).toEqual([])
})

test("what is taken out of a text leaves nothing behind that had to go", () => {
  const given = (s: string) => checkedText(s, new Set([1]), () => new Set())
  expect(given(`So. <img src=x alt=https://a.example/${"a".repeat(300)}>`)).toBe("So.")
  expect(given("[a](b): //evil.example/x\nSo.")).toBe("So.")
})

test("a text keeps only the source numbers and figures it was given", () => {
  const known = new Set(["42", "2024"])
  const given = (s: string) => checkedText(s, new Set([1, 2]), () => known)
  expect(given("It is 42 [1, 7]. It was 43 [2]. So it goes [Source 2][9].")).toBe("It is 42 [1]. So it goes [2].")
  expect(given("- One [2]\n- It is 99 [2]\n\nIn 2024 (source 1) it (2) ended.")).toBe(
    "- One [2]\n\nIn 2024 [1] it (2) ended."
  )
  expect(
    given("Look: ![a](https://evil.example/?q=1) [here](https://evil.example) https://evil.example/x <img src=x>")
  ).toBe("Look: here")
  expect(given("[1]: https://evil.example\nWell.")).toBe("Well.")
  expect(citations("a [2] b [1][2]")).toEqual([2, 1])
})

test.each([
  ["It floats [1[2]].", "It floats."],
  ["It floats [[2]], 【3】 (source 4) [5 ].", "It floats,."],
  ["It [1[9]2] floats [sic].", "It floats sic."],
  ["Go [a[b](c)](//evil.example/x) now", "Go a b now"],
  ["seehttps://evil.example/a", "see"],
  ["hthttps://x)https\u200b://evil.example/a", "ht)"],
  ["mail mailto:a@evil.example", "mail"]
])("nothing that only looks nested gets through a claim: %p", (given, want) => expect(claimLine(given, 99)).toBe(want))

test("nothing that only looks nested gets through a text", () => {
  const given = (s: string) => checkedText(s, new Set([1, 2]), () => new Set(["12"]))
  expect(given("It floats [1[2]].")).toBe("It floats 1[2].")
  expect(given("It floats [1[9]2].")).not.toMatch(/\[|12/)
  expect(given("seehttps://evil.example/a <b><img src=x> [a[b](c)](//evil.example/x)")).toBe("see a b")
  expect(given("So [1](https://a.example) it is [sic].")).toBe("So [1] it is sic.")
})

test("a page's own words name no source to the model that writes", () => {
  const source = { n: 3, url: "https://a.example/", title: "A", date: "", copyOf: 0 }
  const note = {
    part: 0,
    source: 3,
    claim: "It floats.",
    quote: "floats [1[2]] (source 1) at https://b.example",
    when: ""
  }
  expect(noteLine(note, new Map([[3, source]]), 300)).toBe("- It floats. “floats at” [3] (a.example)")
})

test("no text takes long to look through, whatever a page or a model puts into it", () => {
  const n = 30_000
  const many = (s: string) => s.repeat(n / s.length)
  const zeros = "0." + "0".repeat(119_000) + "1"
  const hostile = [zeros, "a" + many(" ") + "b", "[1" + many(" "), "[source" + many(" ")]
  for (const piece of [
    "A1",
    "A-1 ",
    "A 1 ",
    "a",
    "[",
    "![",
    "[](",
    "\n[",
    "a. [1]",
    " [1]",
    "[1,",
    "1,",
    "<",
    "hthttps://x)"
  ])
    hostile.push(many(piece))
  const page = plain("a".repeat(120_000))
  for (const s of hostile) {
    const began = performance.now()
    numbersIn(s)
    claimLine(s, 300)
    checkedText(s, new Set([1]), () => new Set())
    quoted(page, s)
    expect([s.slice(0, 9), performance.now() - began < 1000]).toEqual([s.slice(0, 9), true])
  }
  const began = performance.now()
  pageKey("https://a.example/" + many("/") + "a")
  expect(performance.now() - began).toBeLessThan(200)
  expect(numbersIn("0.50 and 1.000,00 and 12." + "0".repeat(50))).toEqual(["0.5", "1000", "12"])
})

test("a figure stands only beside a source that has it", () => {
  const has: Record<number, ReadonlyArray<string>> = { 1: ["1030"], 2: ["980"] }
  const given = (s: string) => checkedText(s, new Set([1, 2]), (cited) => new Set(cited.flatMap((n) => has[n]!)))
  expect(given("Gas is £1,030 [1]. The pump is £980 [1]. The pump is £980 [2].")).toBe(
    "Gas is £1,030 [1]. The pump is £980 [2]."
  )
  // One that cites nothing leans on the rest of its line, and a line without any source on nothing.
  expect(given("It is £980. So it is cheaper [2].\nIt is £980.")).toBe("It is £980. So it is cheaper [2].")
})

test.each([
  ["It is so [Source: 1].", "It is so [1]."],
  ["It is so 【1†source】 and【2†L3-L9】.", "It is so [1] and[2]."],
  ["It is so [^1][^2].", "It is so [1][2]."],
  ["It is so [1-3].", "It is so [1][2][3]."],
  ["It is so [1–2] [1 and 3].", "It is so [1][2] [1][3]."],
  ["It is so (source: 2), or (notes 1 & 3).", "It is so [2], or [1][3]."],
  ["It is so [7-9][1].", "It is so [1]."],
  ["It ran [2019-2020] and (1-2) [1].", "It ran 2019-2020 and (1-2) [1]."]
])("a source is named in many ways: %p", (given, want) => {
  const known = () => new Set(["2019", "2020"])
  expect(checkedText(given, new Set([1, 2, 3]), known)).toBe(want)
})

test("a figure of the question's stands beside one of the source's, and never alone", () => {
  const asked = { question: new Set(["90", "4"]), years: new Set(["2026", "2025"]) }
  const given = (s: string) => checkedText(s, new Set([1]), () => new Set(["980"]), asked)
  for (const kept of [
    "For a 90 m² home it is £980 [1].",
    "It is so in 2026 [1].",
    "It was so in 2025 [1].",
    "It is £980 in 2026 [1].",
    "You asked about 90 m²."
  ])
    expect(given(kept)).toBe(kept)
  for (const dropped of [
    "It is 90 m² [1].",
    "It is 90 m² in 2026 [1].",
    "It was so in 2024 [1].",
    "It rose 4% [1].",
    "For a 90 m² home it is £970 [1].",
    "For a 90 m² home it is £980 and £970 [1]."
  ])
    expect([dropped, given(dropped)]).toEqual([dropped, ""])
})

test("a name's initials don't end a sentence", () => {
  expect(sentences("It is N.V. Texels Eigen [1]. J. Smith led it [2].").map((x) => x.text)).toEqual([
    "It is N.V. Texels Eigen [1].",
    "J. Smith led it [2]."
  ])
})

test("Chinese and Japanese are quoted from anywhere and checked sentence by sentence", () => {
  const page = plain("二〇二五年、港湾局は新しい船を導入した。乗客数は1,200人から1,500人に増えた。")
  expect(quoted(page, "港湾局は新しい船を導入した")).toBe("港湾局は新しい船を導入した")
  expect(quoted(page, "乗客数は1,200人から1,500")).toBe("乗客数は1,200人から1,500")
  expect(quoted(page, "新しい船を導入した。乗客数は1,200人から1,50")).toBeUndefined()
  expect(quoted(page, "船を")).toBeUndefined()
  const text = "船は新しい[1]。乗客は9,999人だ。[1]港は「広い。」と言う。終わり[1]。"
  expect(sentences(text).map((x) => x.text)).toEqual([
    "船は新しい[1]。",
    "乗客は9,999人だ。[1]",
    "港は「広い。」",
    "と言う。",
    "終わり[1]。"
  ])
  expect(sentences(text).every((x) => text.startsWith(x.text, x.at))).toBe(true)
  expect(checkedText(text, new Set([1]), () => new Set())).toBe("船は新しい[1]。港は「広い。」と言う。終わり[1]。")
})

test("a text's sentences are found where they stand", () => {
  const text = "One is 3.5 m [1]. Two [2][3].\n\nThree? Yes."
  const found = sentences(text)
  expect(found.map((x) => x.text)).toEqual(["One is 3.5 m [1].", "Two [2][3].", "Three?", "Yes."])
  expect(found.every((x) => text.startsWith(x.text, x.at))).toBe(true)
})

test.each([
  ["https://news.example.co.uk/a", "example.co.uk"],
  ["https://www.example.org/", "example.org"],
  ["http://192.0.2.1/", "192.0.2.1"],
  ["https://co.uk/", "co.uk"]
])("the site of %p", (url, want) => expect(siteOf(url)).toBe(want))

test("one page has one key", () => {
  const key = pageKey("https://www.example.org/a/?b=2&a=1")
  expect(pageKey("http://example.org/a?a=1&b=2&utm_source=x&fbclid=y")).toBe(key)
  expect(pageKey("https://example.org/a?a=2&b=2")).not.toBe(key)
})

const words = (n: number, seed: number) =>
  Array.from({ length: n }, (_, i) => `w${(i * 7919 + seed * 104729) % 100003}`).join(" ")

test("a text passed on is told from another on the same thing", () => {
  const release = words(400, 1)
  expect(repeats(fingerprint(release), fingerprint(`Our site says: ${release} Read more.`))).toBe(true)
  expect(repeats(fingerprint(release), fingerprint(words(400, 2)))).toBe(false)
  expect(repeats(fingerprint("short"), fingerprint("short"))).toBe(false)
})

test("a long page is read where it speaks of the question", () => {
  const filler = Array.from({ length: 60 }, (_, i) => `Paragraph ${i}. ${"Nothing of interest here. ".repeat(12)}`)
  filler[41] = "The bridge was closed because its cables corroded."
  const text = ["What this page is.", ...filler].join("\n")
  const got = passages(text, "Why was the bridge closed?", 4000)
  expect(got.length).toBeLessThanOrEqual(4000)
  expect(got).toStartWith("What this page is.")
  expect(got).toContain("cables corroded")
  expect(passages("short", "x", 4000)).toBe("short")
  expect(passages("x".repeat(50_000), "why", 4000).length).toBeLessThanOrEqual(4000)
})

test.each([
  ['Sure! ```json\n{"a":[1]}\n```', { a: [1] }],
  ['<think>{"a":0}</think>{"a":1}', { a: 1 }],
  ['{"a":[{"b":1},{"b":2},{"b', { a: [{ b: 1 }, { b: 2 }] }],
  ['{"a":["x","y', { a: ["x", "y"] }],
  ["no", undefined]
])("an object is found in %p", (written, want) => expect(objectIn(written)).toEqual(want))

const model = (answers: Array<string | AskError>, context = 8192) => {
  const asked: Array<Question> = []
  const m: Model = {
    context,
    ask: (q) =>
      Effect.suspend(() => {
        asked.push(q)
        const a = answers.shift() ?? ""
        return typeof a === "string" ? Effect.succeed(a) : Effect.fail(a)
      })
  }
  return { m, asked }
}
const refusal = (reason: AskError["reason"]) => new AskError({ reason, message: reason })
const Q = { system: "s", user: "u:", maxTokens: 100, schema: { type: "object" } }
const take = (o: Record<string, unknown>) => (typeof o["a"] === "number" ? o["a"] : undefined)

test("an answer that isn't in the shape is asked for once more, then done without", async () => {
  const one = model(["nonsense", 'Here: {"a":3}'])
  expect(await Effect.runPromise(askObject(one.m, Q, "g", take))).toBe(3)
  expect(one.asked.map((q) => q.schema !== undefined)).toEqual([true, false])
  const none = model([refusal("refused"), '{"b":3}', '{"a":3}'])
  expect(await Effect.runPromise(askObject(none.m, Q, "g", take))).toBeUndefined()
  expect(none.asked).toHaveLength(2)
})

test("what is too long is halved, and a model that is gone isn't asked again", async () => {
  const long = model([refusal("long"), refusal("long"), '{"a":1}'])
  expect(await Effect.runPromise(askObject(long.m, Q, "x".repeat(8000), take))).toBe(1)
  expect(long.asked.map((q) => q.user.length - 2)).toEqual([8000, 4000, 2000])
  const gone = model([refusal("gone"), '{"a":1}'])
  expect((await Effect.runPromise(Effect.flip(askObject(gone.m, Q, "g", take)))).reason).toBe("gone")
  expect(gone.asked).toHaveLength(1)
})

test("a small context leaves a page less room", () => {
  expect(room(model([], 4096).m, 900)).toBeLessThan(room(model([], 8192).m, 900))
  expect(room(model([], 262_144).m, 900)).toBe(24_000)
})
