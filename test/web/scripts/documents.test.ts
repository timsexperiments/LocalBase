// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What readers share, with a reader that makes up its pages. Real PDFs are read in test/browser. */
import { afterEach, expect, jest, mock, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { script } from "./support.ts"

/** What page n holds. A text that ends in a question mark is one that lost some of itself. */
type Read = (n: number, room: number) => string | Promise<string>
let pages: { count: number; read: Read } = { count: 0, read: () => "" }
let password: string | undefined
let closed = 0

const fail = (code?: string) => {
  throw Object.assign(new Error("raw"), { code })
}

mock.module(fileURLToPath(new URL("../../../assets/web/static/js/document-pdf.js", import.meta.url)), () => ({
  open: async (_: File, { signal, askPassword }: any) => {
    for (let again = false; password !== undefined; again = true) {
      const given = await askPassword(again)
      if (given === null) fail("password")
      if (given === password) break
    }
    if (pages.count < 0) fail("damaged")
    const stopped = new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
    stopped.catch(() => {})
    return {
      count: pages.count,
      read: (n: number, room: number) =>
        Promise.race([
          (async () => {
            const text = await pages.read(n, room)
            return { text, partial: text.endsWith("?") }
          })(),
          stopped
        ]),
      close: () => void closed++
    }
  }
}))

const { isDocument, readDocument, sectionList } = await script("documents")

const hold = (...texts: ReadonlyArray<string>) => {
  pages = { count: texts.length, read: (n) => texts[n - 1]! }
}
const file = (name = "a.pdf", type = "") => new File(["%PDF"], name, { type })
const read = (options: object = {}, given = file()) => readDocument(given, { maxBytes: 1000, ...options })

afterEach(() => {
  password = undefined
  closed = 0
  jest.useRealTimers()
})

test("a document is known by its name or its type", () => {
  const given = [file("A.PDF"), file("scan", "application/pdf"), file("a.txt"), file("constructor"), file("a.docx")]
  expect(given.map(isDocument)).toEqual([true, true, false, false, false])
})

test("pages come in order, each after its mark, and progress is told", async () => {
  hold("one", "two")
  const seen: Array<string> = []
  const { text, notes } = await read({ onProgress: (...at: Array<unknown>) => seen.push(at.join()) })
  expect(text).toBe("[Page 1]\n\none\n\n[Page 2]\n\ntwo")
  expect([notes, seen, closed]).toEqual([[], ["0,0,page", "1,2,page", "2,2,page"], 1])
})

test("pages without text, and pages that fail, are named in the text and in a note", async () => {
  pages = { count: 7, read: (n) => (n === 5 ? fail() : n === 2 || n === 3 ? "" : n === 7 ? "h?" : `p${n}`) as string }
  const { text, notes } = await read()
  expect(text).toContain("[Page 2: no readable text]\n\n[Page 3: no readable text]\n\n[Page 4]\n\np4")
  expect(text).toContain("[Page 5: could not be read]")
  expect(text).toContain("[Page 7: some of its text could not be read]\n\nh?")
  expect(notes).toEqual([
    "Pages 2–3 of a.pdf have no readable text, so only the rest was read. They may be blank or scanned, or in a font that can’t be read.",
    "Some of the text on page 7 of a.pdf couldn’t be read.",
    "Page 5 of a.pdf couldn’t be read. Only the rest was."
  ])
})

test("lists of pages are short", () => {
  expect(sectionList("Page", [4])).toBe("Page 4")
  expect(sectionList("Page", [2, 5, 6, 7, 9])).toBe("Pages 2, 5–7 and 9")
})

test.each([
  ["one with no text at all", { count: 2, read: () => "" }, "may be a scan"],
  ["a damaged one", { count: -1, read: () => "" }, "damaged"],
  ["one whose every page fails", { count: 2, read: () => fail() }, "damaged"],
  ["one with too many pages", { count: 2001, read: () => "x" }, "2,001 pages. Up to 2,000"],
  ["one with too much text", { count: 9, read: () => "x".repeat(400) }, "its first 2 pages of 9 would fill"],
  ["one page the reader gave up on", { count: 1, read: () => fail("tooMuchText") }, "less than its first page"]
])("%s is refused with the reason", async (_, given, reason) => {
  pages = given
  await expect(read()).rejects.toThrow(reason)
})

test("a file over 50 MiB is refused unopened", async () => {
  const large = Object.defineProperty(file(), "size", { value: 50 * 1024 * 1024 + 1 })
  await expect(read({}, large)).rejects.toThrow("up to 50 MiB")
})

test("a password is asked for until it is right, or given up", async () => {
  hold("secret")
  password = "open"
  const answers = ["no", "open"]
  const asked: Array<unknown> = []
  const askPassword = async (name: string, again: boolean) => {
    asked.push([name, again])
    return answers.shift() ?? null
  }
  expect((await read({ askPassword })).text).toContain("secret")
  expect(asked).toEqual([
    ["a.pdf", false],
    ["a.pdf", true]
  ])
  await expect(read({ askPassword })).rejects.toThrow("protected by a password")
})

test("cancelling ends it with the canceller's reason, and closes the reader", async () => {
  pages = { count: 1, read: () => new Promise<string>(() => {}) }
  const controller = new AbortController()
  const reading = read({ signal: controller.signal, onProgress: (n: number) => n && controller.abort("stopped") })
  await expect(reading.catch((e: unknown) => e)).resolves.toBe("stopped")
  expect(closed).toBe(1)
})

test("a page that never ends is given up on, but typing a password takes as long as it takes", async () => {
  jest.useFakeTimers()
  password = "open"
  pages = { count: 1, read: () => new Promise<string>(() => {}) }
  const askPassword = async () => {
    jest.advanceTimersByTime(10 * 60_000)
    return "open"
  }
  const reading = read({
    askPassword,
    onProgress: (n: number) => n && queueMicrotask(() => jest.advanceTimersByTime(31_000))
  })
  await expect(reading).rejects.toThrow("takes too long")
  expect(closed).toBe(1)
})
