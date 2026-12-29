// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What readers share, with a reader that makes up its pages. Real PDFs are read in test/browser. */
import { afterEach, expect, jest, mock, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { docx, oldContainer, xlsx } from "../../browser/offices.ts"
import { delta, events, script, useGlobals } from "./support.ts"

/** What page n holds. A text that ends in a question mark is one that lost some of itself. */
type Read = (n: number, room: number) => string | Promise<string>
interface Pages {
  count: number
  read: Read
  ticked?: ReadonlyArray<number>
  unsure?: boolean
  /** The share of page n that pictures take up, or undefined for a blank page. */
  covered?: (n: number) => number | undefined
  /** What else the reader says of every page's pictures. */
  look?: { undrawn?: number; tooBig?: boolean; wide?: boolean }
  /** A picture on every page can't be drawn. */
  lost?: boolean
}
let pages: Pages = { count: 0, read: () => "" }
let drawn = 0
let password: string | undefined
let closed = 0

const fail = (code?: string) => {
  throw Object.assign(new Error("raw"), { code })
}

mock.module(fileURLToPath(new URL("../../../assets/web/static/js/document-pdf.js", import.meta.url)), () => ({
  open: async (_: ArrayBuffer, { signal, askPassword }: any) => {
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
            return {
              ...{ text, partial: text.endsWith("?"), ticked: pages.ticked?.includes(n), unsure: pages.unsure },
              ...{ covered: pages.covered?.(n) ?? 0, ...pages.look }
            }
          })(),
          stopped
        ]),
      draw: async (n: number) => {
        drawn++
        return { lost: pages.lost, ...(pages.covered?.(n) !== undefined && { jpeg: n }) }
      },
      close: () => void closed++
    }
  }
}))

// An Office file is read by what its worker runs, without the worker.
const { openOffice } = await script("office")
const { readAttachments } = await script("chat-files")
const { readPicture } = await script("read-picture")
const globals = useGlobals()
/** What a sheet's or slide's reader gives in place of a real file's. */
let sections: any
mock.module(fileURLToPath(new URL("../../../assets/web/static/js/document-office.js", import.meta.url)), () => ({
  open: async (data: ArrayBuffer, { extension }: any) =>
    sections
      ? { ...sections, close: () => {} }
      : { ...(await openOffice(new Uint8Array(data), extension)), close: () => {} }
}))

const { isDocument, readDocument, sectionList } = await script("documents")

const hold = (...texts: ReadonlyArray<string>) => {
  pages = { count: texts.length, read: (n) => texts[n - 1]! }
}
const file = (name = "a.pdf", type = "") => new File(["%PDF"], name, { type })
const read = (options: object = {}, given = file()) => readDocument(given, { maxBytes: 1000, ...options })

afterEach(() => {
  password = undefined
  sections = undefined
  closed = drawn = 0
  jest.useRealTimers()
})

test("a document is known by its name or its type", () => {
  const word = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  const documents = [
    file("A.PDF"),
    file("scan", "application/pdf"),
    file("a.docx"),
    file("letter", word),
    file("a.xlsm")
  ]
  const others = [file("a.txt"), file("constructor"), file("a.odt"), file("a")]
  expect([documents.every(isDocument), others.some(isDocument)]).toEqual([true, false])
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

const sighted = { name: "Seer", read: async (jpeg: number) => ({ text: `words of ${jpeg}`, partial: false }) }
const unsighted = { advice: "Choose Seer." }

test("a scanned page is read by a model that sees, and says so", async () => {
  // 1 has words, 2 none, 3 a page number on a scan, 4 a caption beside a small picture, 5 is blank
  pages = {
    count: 5,
    read: (n) => ["text", "", "- 3 -", "Fig. 1", ""][n - 1]!,
    covered: (n) => [0, 1, 0.9, 0.2][n - 1]
  }
  const { text, notes, sections, scanned } = await read({ see: sighted })
  const mark = "a scan, read by a model that can get words and numbers wrong"
  expect(text).toBe(
    [
      "[Page 1]\n\ntext",
      `[Page 2: ${mark}]\n\nwords of 2`,
      `[Page 3: ${mark}]\n\n- 3 -\n\nwords of 3`,
      "[Page 4]\n\nFig. 1",
      "[Page 5: no readable text]"
    ].join("\n\n")
  )
  expect(text.slice(sections[1].start, sections[1].end)).toBe("words of 2")
  expect(scanned).toBe(true)
  expect(notes[0]).toBe(
    "Pages 2–3 of a.pdf are scans, read by Seer. It can get words wrong, and above all numbers. Check what matters in the file itself."
  )
})

test("without a model that sees, scans are named with what to do", async () => {
  pages = { count: 3, read: (n) => (n === 1 ? "text" : n === 2 ? "" : "- 3 -"), covered: (n) => (n === 1 ? 0 : 1) }
  const { text, notes, scanned } = await read({ see: unsighted })
  expect(text).toContain(
    "[Page 2: a scan, not read]\n\n[Page 3: a scan, of which only the text typed on it was read]\n\n- 3 -"
  )
  expect([scanned, notes]).toEqual([
    undefined,
    ["Pages 2–3 of a.pdf are scans, and the words in the pictures weren’t read. Choose Seer."]
  ])
  pages = { count: 2000, read: () => "", covered: () => 1 }
  await expect(read({ see: unsighted, maxBytes: 128 * 1024 })).rejects.toThrow(
    "a.pdf is a scan, which is pictures of pages. Choose Seer."
  )
})

test("ten scanned pages are read, and the rest are named without drawing each", async () => {
  pages = { count: 40, read: () => "", covered: () => 1 }
  const { text, notes } = await read({ see: sighted, maxBytes: 10_000 })
  expect(text).toContain("words of 10\n\n[Page 11: a scan, not read]")
  const over = "Pages 11–40 of a.pdf are scans, and the words in the pictures weren’t read. LocalBase reads up to 10"
  expect(notes[1]).toStartWith(over)
  expect(drawn).toBe(20)
})

test.each([
  ["a model that sees", sighted, "11–30"],
  ["one that doesn't", unsighted, "1–30"]
])("every stamped scan is checked with %s, and those not read are all named", async (_, see, rest) => {
  pages = { count: 30, read: (n) => `ACME-${1000 + n}`, covered: () => 1 }
  const { text, notes } = await read({ see, maxBytes: 10_000 })
  expect(notes.at(-1)).toStartWith(`Pages ${rest} of a.pdf are scans, and the words in the pictures weren’t read.`)
  expect(text).toContain("[Page 30: a scan, of which only the text typed on it was read]\n\nACME-1030")
})

const TITLE = "Our plan for the coming year, in three parts"
const typed = (length: number) => "typed ".repeat(length).slice(0, length)
const ALSO = "Page 1 of a.pdf also holds a picture. Words in it that aren’t in the page’s own text weren’t read."
test.each<[string, string, Partial<Pages>, "read" | "told of" | "all there"]>([
  ["a stamp over a scan", "Received 4 May", {}, "read"],
  ["a number out of sight over a scan", "7", { look: { undrawn: 1 } }, "read"],
  ["a scan's own words out of sight", typed(400), { look: { undrawn: 400 } }, "all there"],
  ["a few of them", typed(60), { look: { undrawn: 60 } }, "told of"],
  ["much typed over a scan", typed(220), {}, "told of"],
  ["a page of text over a picture", typed(900), {}, "told of"],
  ["a slide's title over its background", TITLE, { look: { wide: true } }, "told of"],
  ["a stamp over a picture too large to draw", "Received 4 May", { look: { tooBig: true } }, "told of"],
  ["a stamp over a picture that can't be unpacked", "Received 4 May", { lost: true }, "told of"],
  ["a caption under a photo", "Fig. 1", { covered: () => 0.4 }, "told of"],
  ["a caption under a small one", "Fig. 1", { covered: () => 0.1 }, "all there"]
])("%s is %#", async (_, own, page, want) => {
  pages = { count: 1, read: () => own, covered: () => 1, ...page }
  const { text, notes, scanned } = await read({ see: sighted })
  expect(text).toContain(own)
  expect([!!scanned, notes.includes(ALSO)]).toEqual([want === "read", want === "told of"])
  // Search has no model to read with, and says so of each it can't vouch for.
  expect((await read()).notes).toEqual(want === "all there" ? [] : [ALSO])
})

test("a picture the model gave nothing for is told of, and one it saw no text in isn't", async () => {
  pages = { count: 1, read: () => "Received 4 May", covered: () => 1 }
  const answering = (none: boolean) => read({ see: { name: "Seer", read: async () => ({ text: "", none }) } })
  expect((await answering(false)).notes).toEqual([ALSO])
  expect((await answering(true)).notes).toEqual([])
})

test("a page that fails keeps those already read, and names the rest with the reason", async () => {
  pages = { count: 8, read: (n) => (n === 8 ? "typed" : ""), covered: (n) => (n === 8 ? 0 : 1) }
  const asked: Array<number> = []
  const see = {
    name: "Seer",
    read: async (n: number) => {
      asked.push(n)
      if (n === 6) throw new Error("The model is busy.")
      return { text: `words of ${n}` }
    }
  }
  const { text, notes } = await read({ see })
  expect(text).toContain("words of 5\n\n[Page 6: a scan, not read]\n\n[Page 7: a scan, not read]\n\n[Page 8]\n\ntyped")
  expect(asked).toEqual([1, 2, 3, 4, 5, 6])
  expect(notes[1]).toBe(
    "Pages 6–7 of a.pdf are scans, and the words in the pictures weren’t read. The model is busy. To try again, remove the file and attach it once more."
  )
})

test("a page the model takes too long over is stopped, and those read are kept", async () => {
  hold("", "")
  pages.covered = () => 1
  jest.useFakeTimers()
  const waits = (n: number, signal: AbortSignal) =>
    n === 1
      ? Promise.resolve({ text: "one" })
      : new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("raw")))
          jest.advanceTimersByTime(5 * 60_000)
        })
  const { text, notes } = await read({ see: { name: "Seer", read: waits } })
  expect(text).toContain("one\n\n[Page 2: a scan, not read]")
  expect(notes[1]).toContain("The model took too long over a page.")
})

test("a scan the model was stopped in, or saw no words in, is told of", async () => {
  hold("", "")
  pages.covered = () => 1
  const see = { name: "Seer", read: async (n: number) => ({ text: n === 1 ? "" : "half", partial: n === 2 }) }
  const { text, notes } = await read({ see })
  expect(text).toContain("[Page 1: no readable text]")
  expect(text).toContain("wrong, some of its text could not be read]\n\nhalf")
  expect(notes.length).toBe(3)
})

test("cancelling stops the model, and why the model can't run is what is said", async () => {
  hold("")
  pages.covered = () => 1
  const controller = new AbortController()
  const waits = (_: unknown, signal: AbortSignal) =>
    new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("the request was stopped")))
      controller.abort(new Error("cancelled"))
    })
  await expect(read({ signal: controller.signal, see: { name: "Seer", read: waits } })).rejects.toThrow("cancelled")
  const refuses = () => Promise.reject(Object.assign(new Error("Not enough memory."), { code: "insufficient_memory" }))
  await expect(read({ see: { name: "Seer", read: refuses } })).rejects.toThrow("Not enough memory.")
  expect(closed).toBe(2)
})

test("Chat says which model could read a scan: one that is ready, or the smallest in the catalog", async () => {
  hold("")
  pages.covered = () => 1
  const attach = (models: ReadonlyArray<object> = []) =>
    readAttachments([new File(["x"], "a.pdf")], { id: "m", name: "Blind", inputs: ["text"] }, [], { models })
  const inputs = ["text", "image"]
  await expect(
    attach([
      { name: "Away", inputs },
      { name: "Seer", ready: true, inputs }
    ])
  ).rejects.toThrow("Blind can’t see pictures. To have them read, choose Seer for this chat and attach the file again.")
  const model = (
    displayName: string,
    storageEstimateGb: number,
    inputModalities = inputs,
    features: Array<string> = []
  ) => ({
    catalog: { kind: "llm", displayName, inputModalities, features, memory: { storageEstimateGb } }
  })
  const data = [
    model("Large", 20),
    model("Small", 4),
    model("Decider", 2, inputs, ["decision"]),
    model("Tiny", 1, ["text"])
  ]
  globals({ fetch: async () => Response.json({ data }) })
  await expect(attach()).rejects.toThrow("get one that can under Models, such as Small.")
})

class Reader {
  result = "data:image/jpeg;base64,eA=="
  onload = () => {}
  readAsDataURL = () => this.onload()
}

const SENTENCE =
  "The committee met on the fourth of May and agreed that the harbour wall should be mended before the winter storms arrive, at a cost not above that of last year. "
const stop = (finish_reason: string) => ({ choices: [{ index: 0, delta: {}, finish_reason }] })

test.each<[string, ReadonlyArray<string>, object, boolean?]>([
  ["words", ["The ", "mill"], { text: "The mill", partial: false }],
  ["words in a code block", ["```markdown\n| a |\n```"], { text: "| a |", partial: false }],
  ["no words", ["NO TEXT."], { text: "", partial: false, none: true }],
  ["nothing", [], { text: "", partial: false }],
  ["a line of dots", ["Index ", ".".repeat(200), " 7"], { text: `Index ${".".repeat(200)} 7`, partial: false }],
  ["a paragraph that is there twice", [SENTENCE, SENTENCE], { text: (SENTENCE + SENTENCE).trim(), partial: false }],
  [
    "a long sentence for ever",
    ["Utah\n", ...Array.from({ length: 50 }, () => SENTENCE)],
    { text: `Utah\n${SENTENCE}`.trim(), partial: true }
  ],
  [
    "one row for ever",
    ["Utah.\n", ...Array.from({ length: 300 }, () => ": )\n")],
    { text: "Utah.\n: )", partial: true }
  ],
  ["the first half", ["The mi"], { text: "The mi", partial: true }, true]
])("what a model writes of a page: %s", async (_, pieces, want, cut = false) => {
  let sent: any
  globals({
    FileReader: Reader,
    fetch: async (_: string, { body }: { body: string }) => {
      sent = JSON.parse(body)
      return events(...pieces.map((content) => delta({ content })), stop(cut ? "length" : "stop"), "[DONE]")
    }
  })
  expect(await readPicture("m", new ArrayBuffer(1))).toEqual({ none: false, ...want })
  expect(sent.messages[0].content[1].image_url.url).toStartWith("data:image/jpeg;base64,")
})

test("a model that got stuck tries again, and only then is kept from repeating", async () => {
  const sent: Array<any> = []
  const answers = [Array.from({ length: 300 }, () => "- "), ["- - -\nThe rest."]]
  globals({
    FileReader: Reader,
    fetch: async (_: string, { body }: { body: string }) => {
      sent.push(JSON.parse(body))
      return events(...answers[sent.length - 1]!.map((content) => delta({ content })), stop("stop"), "[DONE]")
    }
  })
  expect(await readPicture("m", new ArrayBuffer(1))).toEqual({ text: "- - -\nThe rest.", partial: false, none: false })
  expect(sent.map((body) => "dry_multiplier" in body)).toEqual([false, true])
})

test("a model with too little room for a page says what to change", async () => {
  const error = { message: "request (2181 tokens) exceeds the available context size (2048 tokens), try increasing it" }
  globals({ FileReader: Reader, fetch: async () => Response.json({ error }, { status: 400 }) })
  await expect(readPicture("m", new ArrayBuffer(1))).rejects.toThrow("raise the context limit")
})

test("sections say where each page's own words are, even words that look like a mark", async () => {
  const words = "[Page 9]\n\n[Figure 2: The harbour wall failed in 1987]\n\nOrdinary text about quokkas"
  hold(words, "", "three")
  const { text, sections } = await read()
  expect(sections.map((s: any) => [s.name, text.slice(s.start, s.end)])).toEqual([
    ["Page 1", words],
    ["Page 3", "three"]
  ])
})

test("ticked boxes that aren't in the text are told of", async () => {
  pages = { count: 3, read: () => "words", ticked: [1, 3] }
  expect((await read()).notes).toEqual(["a.pdf has ticked boxes on pages 1 and 3. Which ones are ticked wasn’t read."])
})

test("a form whose values may be missing is told of once", async () => {
  pages = { count: 3, read: () => "words", unsure: true }
  expect((await read()).notes).toEqual(["a.pdf is a form, and something typed into it may be missing."])
})

test("a file the browser can't open is refused in plain words", async () => {
  const gone = Object.assign(file(), { arrayBuffer: () => Promise.reject(new DOMException("raw", "NotReadableError")) })
  await expect(read({}, gone)).rejects.toThrow("a.pdf can’t be opened. It may have been moved")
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
  ["one that unpacks to too much", { count: 1, read: () => fail("swollen") }, "unpacks to far more than its size"],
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

test("pages that are each quick enough are given up on once they take five minutes together", async () => {
  jest.useFakeTimers()
  let given = 0
  pages = {
    count: 40,
    read: async () => {
      jest.advanceTimersByTime(20_000)
      given++
      return "words"
    }
  }
  await expect(read()).rejects.toThrow("takes too long")
  expect(given).toBe(15)
})

test.each([
  [
    "a.docx",
    oldContainer("EncryptedPackage"),
    "a.docx is protected by a password, so it wasn’t read. In Word, save a copy"
  ],
  [
    "a.xls",
    oldContainer("Workbook"),
    "a.xls is in Excel’s old format, which can’t be read. Open it in Excel, save it as an Excel workbook (.xlsx)"
  ],
  ["a.pptx", oldContainer("PowerPoint Document"), "a.pptx is in PowerPoint’s old format"],
  ["a.docm", docx("x").subarray(0, 50), "a.docm can’t be read. It’s damaged, or it isn’t really a Word document."],
  ["a.xlsx", docx("x"), "a.xlsx is really a Word document. Change the end of its name to .docx"],
  [
    "a.docx",
    docx("", { more: [{ name: "word/media/image1.png", content: "png" }] }),
    "a.docx has no text. If it holds pictures"
  ],
  ["a.docx", docx("<w:sdt>".repeat(300)), "a.docx is put together in a way that isn’t supported"],
  ["a.docx", docx("many words ".repeat(200)), "and about its first 99% would fill that"]
])("what is wrong with an Office file is said plainly: %s", async (name, bytes, reason) => {
  await expect(read({}, new File([bytes], name))).rejects.toThrow(reason)
})

test("a Word document has no marks, and sheets are marked with their names", async () => {
  const word = await read({}, new File([docx("One\nTwo")], "a.docx"))
  expect(word).toEqual({ text: "One\n\nTwo", sections: [{ name: "", start: 0, end: 8 }], notes: [] })

  const given = xlsx([
    { name: "Boats", data: [["Osprey"]] },
    { name: "Rates", state: "hidden", data: `<row><c><f>1+1</f></c></row>` },
    { name: "Blank", data: "" }
  ])
  const { text, sections, notes } = await read({}, new File([given], "a.xlsx"))
  expect(text).toBe(
    "[Sheet “Boats”]\n\n| | A |\n| --- | --- |\n| 1 | Osprey |\n\n[Sheet “Rates” (hidden)]\n\n| | A |\n| --- | --- |\n| 1 | =1+1 (no saved result) |\n\n[Sheet “Blank”: no readable text]"
  )
  expect(sections.map((s: any) => s.name)).toEqual(["Sheet “Boats”", "Sheet “Rates”"])
  expect(notes).toEqual([
    "Sheet “Blank” of a.xlsx has no readable text, so only the rest was read. It may be blank, or hold only pictures or charts.",
    "Sheet “Rates” of a.xlsx is hidden, and was read too.",
    "a.xlsx has formulas without a saved result on sheet “Rates”. The formulas were read instead. Open it in Excel and save it to have the results."
  ])
})

test("a workbook that is too long says how far it would have fitted, and long lists of sheets are cut short", async () => {
  const rows = Array.from({ length: 200 }, (_, i) => [`row ${i}`])
  const long = xlsx([
    { name: "First", data: [["x"]] },
    { name: "Long", data: rows }
  ])
  await expect(read({}, new File([long], "a.xlsx"))).rejects.toThrow(
    /its first sheet of 2, and then sheet “Long” up to row \d+, would fill that/
  )
  const names = Array.from({ length: 9 }, (_, i) => `S${i + 1}`)
  sections = { count: 9, names, hidden: names.map((_, i) => i + 1), read: () => ({ text: "x" }) }
  expect((await read({}, file("a.xlsx"))).notes).toEqual([
    "Sheets “S1”, “S2”, “S3”, “S4”, “S5” and 4 more of a.xlsx are hidden, and were read too."
  ])
})
