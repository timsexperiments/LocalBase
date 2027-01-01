// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Effect } from "effect"
import { expect, test } from "bun:test"
import { AskError, askObject, type Model, objectIn, type Question, room } from "../../src/research/ask.ts"
import { checkedText, citations, claimLine, numbersIn, plain, quoted, sentences } from "../../src/research/checks.ts"
import { passages } from "../../src/research/passages.ts"
import { fingerprint, pageKey, repeats, siteOf } from "../../src/research/sites.ts"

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

test("a claim holds no address, picture or source number of its own", () => {
  expect(claimLine("See ![x](https://a.example/p.png) [the *site*](https://b.example) at www.c.example [3].", 99)).toBe(
    "See x the site at."
  )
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
  ).toBe("Look:  here")
  expect(given("[1]: https://evil.example\nWell.")).toBe("Well.")
  expect(citations("a [2] b [1][2]")).toEqual([2, 1])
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

test("a name's initials don't end a sentence", () => {
  expect(sentences("It is N.V. Texels Eigen [1]. J. Smith led it [2].").map((x) => x.text)).toEqual([
    "It is N.V. Texels Eigen [1].",
    "J. Smith led it [2]."
  ])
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
