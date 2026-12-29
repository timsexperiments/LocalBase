// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Word, Excel and PowerPoint files as text. test/browser/pages/officeJourneys.ts reads them in the page. */
import { describe, expect, test } from "bun:test"
import {
  docx,
  type Entry,
  item,
  oldContainer,
  paragraph,
  pptx,
  run,
  shape,
  sharedStringsXlsx,
  slideTable,
  sparseXlsx,
  wordTable,
  xlsx,
  zip
} from "../../browser/offices.ts"
import { expectWorkInStep } from "../../growth.ts"
import { script } from "./support.ts"

const { openOffice } = await script("office")
const { openZip } = await script("office-zip")
const { readXml } = await script("office-xml")
const { formatOf, shown, columnLetters } = await script("office-excel")
const { numeral } = await script("office-word")

const ROOM = 128 * 1024
const open = (bytes: Uint8Array, extension: string) => openOffice(bytes, extension)
const word = async (bytes: Uint8Array, room = ROOM) => (await open(bytes, "docx")).read(1, room)
const sections = async (bytes: Uint8Array, extension: string) => {
  const file = await open(bytes, extension)
  const texts: Array<any> = []
  for (let n = 1; n <= file.count; n++) texts.push(await file.read(n, ROOM))
  return { file, texts }
}
const code = (promise: Promise<unknown>) =>
  promise.then(
    () => "read",
    (e: any) => e.code ?? `${e}`
  )

describe("the archive", () => {
  const limits = { entries: 5, part: 1000, all: 1500 }
  const read = async (bytes: Uint8Array, ...paths: ReadonlyArray<string>) => {
    const archive = openZip(bytes, limits)
    let size = 0
    for (const path of paths) for await (const piece of archive.unpack(path)) size += piece.length
    return size
  }
  const a: Entry = { name: "a.xml", content: "a".repeat(900) }
  const b: Entry = { name: "b.xml", content: "b".repeat(900) }

  test("gives parts packed either way, whatever the case of their names, after a comment", async () => {
    const bytes = zip([a, { ...b, store: true }], { comment: "PK\x05\x06 a comment" })
    expect(await read(bytes, "A.XML")).toBe(900)
    expect(await read(bytes, "b.xml")).toBe(900)
  })

  test("may have bytes after its end, and backslashes in its names, but not one name both ways", async () => {
    expect(await read(new Uint8Array([...zip([a]), 0]), "a.xml")).toBe(900)
    expect(await read(zip([{ ...a, name: "xl\\a.xml" }]), "xl/a.xml")).toBe(900)
    const both = zip([
      { ...a, name: "xl\\a.xml" },
      { ...a, name: "xl/a.xml" }
    ])
    expect(await code(read(both, "xl/a.xml"))).toBe("odd")
  })

  const says = (more: NonNullable<Entry["says"]>) => zip([a, { ...b, says: more }])
  test.each<[string, Uint8Array, string]>([
    [
      "a part that says it is small and isn't",
      zip([{ name: "a.xml", content: "a".repeat(1001), says: { size: 1 } }]),
      "swollen"
    ],
    ["too many entries", zip(Array.from({ length: 6 }, (_, i) => ({ name: `${i}`, content: "" }))), "odd"],
    ["one name twice", zip([a, { ...a, name: "A.xml" }]), "odd"],
    ["two entries in one place", zip([a, { ...a, name: "b.xml", says: { at: 0, localName: "b.xml" } }]), "odd"],
    ["another name before the part", says({ localName: "c.xml" }), "odd"],
    ["an encrypted part", says({ flags: 1 }), "odd"],
    ["a method that isn't deflate", says({ method: 12 }), "odd"],
    ["a ZIP64 part", says({ packed: 0xffffffff }), "odd"],
    ["a part that goes on into the directory", says({ packed: 5000 }), "damaged"],
    ["a part with other content than was packed", zip([{ ...a, says: { crc: 1 } }]), "damaged"],
    ["packed bytes that aren't", zip([{ ...a, raw: { size: 9, crc: 9 } }]), "damaged"],
    ["a wrong number of entries", zip([a, b], { count: 1 }), "damaged"],
    ["half an archive", zip([a, b]).subarray(0, 100), "damaged"],
    ["a comment that goes on past its end", zip([a], { comment: "abc" }).subarray(0, -1), "damaged"],
    ["nothing", new Uint8Array(), "damaged"]
  ])("%s is refused", async (_, bytes, expected) => {
    expect(await code(read(bytes, "a.xml"))).toBe(expected)
  })

  test("entries that overlap are refused", async () => {
    // b's packed bytes hold an entry of their own, which the directory names too.
    const inner = zip([{ name: "in.xml", content: "x", store: true }])
    const outer = zip([
      { name: "b.xml", content: inner, store: true },
      { ...a, name: "in.xml" }
    ])
    const view = new DataView(outer.buffer)
    const directory = view.getUint32(outer.length - 6, true)
    const second = directory + 46 + 5
    view.setUint32(second + 42, 30 + 5, true)
    view.setUint32(second + 20, 1, true)
    view.setUint16(second + 10, 0, true)
    expect(await code(read(outer, "b.xml"))).toBe("odd")
  })

  test("what is unpacked is counted over all parts, each time", async () => {
    expect(await code(read(zip([a, b]), "a.xml", "b.xml"))).toBe("swollen")
    expect(await code(read(zip([a]), "a.xml", "a.xml"))).toBe("swollen")
  })
})

describe("XML", () => {
  const read = async (text: string | Uint8Array, size = 1 << 20) => {
    const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text
    const pieces = (async function* () {
      for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size)
    })()
    const seen: Array<string> = []
    const handler: any = {
      child: (name: string, attribute: (name: string) => string | undefined) => {
        seen.push(`<${name}${["a", "*:id", "id"].map((key) => attribute(key) ?? "").join("|")}>`)
        return name === "skipped" ? null : { ...handler, end: () => seen.push(`</${name}>`) }
      },
      text: (text: string) => seen.push(text)
    }
    await readXml(pieces, handler)
    return seen.join("")
  }

  const sample = `<?xml version="1.0"?><!-- > <x> --><p:r a="1 &gt; 2 > 1" r:id='é"' id="7"><b/>x &amp; &#x1F600;&#65; <![CDATA[<i>&amp;]]]]><skipped>no<c/></skipped>é</p:r>\n`
  const expected = `<r1 > 2 > 1|é"|7><b||></b>x & 😀A <i>&amp;]]<skipped||>é</r>`
  test.each([1, 2, 3, 7, 1000])("reads the same however it comes, %i bytes at a time", async (size) => {
    expect(await read(sample, size)).toBe(expected)
  })
  test("reads UTF-16", async () => {
    expect(await read(new Uint8Array(Buffer.from(`\ufeff${sample}`, "utf16le")), 3)).toBe(expected)
  })

  test.each([1, 1000])("reads a Western encoding that the file names, %i bytes at a time", async (size) => {
    const xml = `<?xml version="1.0" encoding="ISO-8859-1"?><r>50 £, 20 °C</r>`
    expect(await read(new Uint8Array(Buffer.from(xml, "latin1")), size)).toBe("<r||>50 £, 20 °C</r>")
  })

  test("only the first version of an alternative is read", async () => {
    const xml = `<r><mc:AlternateContent><mc:Choice id="1">new</mc:Choice><mc:Choice>x</mc:Choice><mc:Fallback>old</mc:Fallback></mc:AlternateContent></r>`
    expect(await read(xml)).toBe("<r||>new</r>")
  })

  test.each([
    ["a DTD", `<!DOCTYPE r [<!ENTITY a "aaaa">]><r>&a;</r>`, "damaged"],
    ["an entity nobody defined", "<r>&a;</r>", "damaged"],
    ["a character that doesn't exist", "<r>&#x110000;</r>", "damaged"],
    ["a tag that is one long word", `<a ${"x".repeat(1 << 20)}/>`, "damaged"],
    ["tags that cross", "<a><b></a></b>", "damaged"],
    ["a missing end", "<a><b></b>", "damaged"],
    ["two outermost elements", "<a/><b/>", "damaged"],
    ["a tag that never ends", `<a b="`, "damaged"],
    ["nothing", "", "damaged"],
    ["nesting without end", "<a>".repeat(1000), "odd"],
    ["bytes that aren't UTF-8", new Uint8Array([60, 97, 62, 0xff, 60, 47, 97, 62]), "damaged"]
  ])("%s is refused", async (_, xml, expected) => {
    expect(await code(read(xml))).toBe(expected)
  })
})

describe("which kind of file it is", () => {
  const book = xlsx([{ name: "A", data: [["x"]] }])
  test.each<[string, Uint8Array, string]>([
    ["a protected file", oldContainer("EncryptedPackage"), "locked"],
    ["an old file with a new name", oldContainer("WordDocument"), "old"],
    ["a workbook", book, "other"],
    ["a PDF", new TextEncoder().encode("%PDF-1.7"), "other"],
    ["any other archive", zip([{ name: "a.txt", content: "hello" }]), "damaged"],
    [
      "a file without its main part",
      docx("", { more: [{ name: "_rels/.rels", content: "<Relationships/>" }] }),
      "damaged"
    ],
    ["plain text", new TextEncoder().encode("hello"), "damaged"]
  ])("%s isn't a .docx", async (_, bytes, expected) => {
    expect(await code(open(bytes, "docx"))).toBe(expected)
  })
})

describe("Word", () => {
  test("headings, lists, links and tables become Markdown", async () => {
    const body = [
      paragraph("Harbour report", `<w:pStyle w:val="H1"/>`),
      paragraph(`${run("The ")}<w:hyperlink r:id="rId7">${run("tide log")}</w:hyperlink>${run(" is <here> & now")}`),
      paragraph("Steps", `<w:pStyle w:val="Mine"/>`),
      item("Open"),
      item("slowly", 1, 1),
      item("surely", 1, 1),
      item("inch by inch", 1, 2),
      item("Count"),
      item("again", 1, 1),
      paragraph("Between"),
      item("Red", 2),
      item("Fifth", 3),
      item("Sixth", 3),
      wordTable([
        ["Boat", "Length"],
        ["Osprey | two", `${paragraph("1")}${paragraph("2")}`]
      ]),
      wordTable([[paragraph("Only for its looks")]])
    ].join("")
    expect((await word(docx(body))).text).toBe(
      `# Harbour report

The tide log is <here> & now

## Steps

1. Open
  (a) slowly
  (b) surely
    1.b.i inch by inch
2. Count
  (a) again

Between

- Red
5. Fifth
6. Sixth

| Boat | Length |
| --- | --- |
| Osprey \\| two | 1 2 |

Only for its looks`
    )
  })

  test("tracked changes are read as accepted, and hidden text and field codes left out", async () => {
    const deleted = `<w:del w:id="1"><w:r><w:delText>gone</w:delText></w:r></w:del><w:moveFrom>${run("moved")}</w:moveFrom>`
    const field = (inside: string) => `<w:r><w:fldChar w:fldCharType="${inside}"/></w:r>`
    const body = [
      paragraph(
        `${run("Kept ")}${deleted}<w:ins>${run("added")}</w:ins>${run("unseen", "<w:vanish/>")}${run("!", `<w:vanish w:val="0"/>`)}`
      ),
      paragraph("One ", `<w:rPr><w:del w:id="2"/></w:rPr>`),
      paragraph("line"),
      paragraph(
        `${field("begin")}<w:r><w:instrText>PAGE</w:instrText></w:r>${run("code")}${field("separate")}${run("12")}${field("end")}${run(" pages")}`
      ),
      `<w:tbl><w:tr><w:tc>${paragraph("a")}</w:tc><w:tc>${paragraph("b")}</w:tc></w:tr><w:tr><w:trPr><w:del/></w:trPr><w:tc>${paragraph("gone")}</w:tc></w:tr></w:tbl>`
    ].join("")
    expect((await word(docx(body))).text).toBe("Kept added!\n\nOne line\n\n12 pages\n\n| a | b |\n| --- | --- |")
  })

  test("notes and comments are marked where they belong and come after, and headers and text boxes once", async () => {
    const refer = (kind: string, id: number) => `<w:r><w:${kind}Reference w:id="${id}"/></w:r>`
    const box = `<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><w:txbxContent>${paragraph("In a box")}</w:txbxContent></w:drawing></mc:Choice><mc:Fallback><w:pict><w:txbxContent>${paragraph("In a box")}</w:txbxContent></w:pict></mc:Fallback></mc:AlternateContent></w:r>`
    const body = paragraph(
      `${run("Low")}${refer("footnote", 2)}${run(" tide")}${refer("endnote", 1)}${refer("comment", 1)}${box}`
    )
    const extras = {
      footnotes: ["never used", "at noon"],
      endnotes: ["by hand"],
      comments: ["sure?"],
      header: "Harbour Trust"
    }
    expect((await word(docx(body, extras))).text).toBe(
      "Low[^1] tide[^e1] [comment 1]\n\nIn a box\n\n[^1]: at noon\n\n[^e1]: by hand\n\nComments:\n[comment 1] Ana: sure?\n\nHeaders and footers:\nHarbour Trust"
    )
  })

  test("merged cells keep the columns in line, and a table in a cell stays on its row", async () => {
    const wide = `<w:tcPr><w:gridSpan w:val="2"/></w:tcPr>${paragraph("Boat")}`
    const inner = wordTable([
      ["a", "b"],
      ["c", "d"]
    ])
    const text = (
      await word(
        docx(
          wordTable([
            [wide, "Length"],
            ["x", "y", inner]
          ])
        )
      )
    ).text
    expect(text).toBe("| Boat | | Length |\n| --- | --- | --- |\n| x | y | a, b c, d |".replace("| |", "|  |"))
  })

  test("what isn't read is told of", async () => {
    const chart = `<w:p><w:r><w:drawing><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"/></w:drawing></w:r></w:p>`
    expect(await word(docx(`${paragraph("x")}${chart}<w:altChunk r:id="rId9"/>`))).toEqual({
      text: "x",
      partial: true,
      notes: ["charts"]
    })
  })

  test("a long run of spaces takes time in step with its length", async () => {
    const spaced = (length: number) => {
      const spaces = " ".repeat(length)
      return docx(`${paragraph(`a${spaces}b`)}${wordTable([["x", `c${spaces}d`]])}`)
    }
    expect((await word(spaced(500_000), 2_000_000)).text).toContain(`${" ".repeat(500_000)}b`)
    await expectWorkInStep(500_000, spaced, (file) => word(file, 2_000_000))
  })

  test("empty paragraphs take none of the room", async () => {
    const body = "<w:p/>".repeat(5000) + paragraph("a word")
    expect((await word(docx(body), 100)).text).toBe("a word")
  })

  test("more text than fits is refused with how much of it did", async () => {
    const body = Array.from({ length: 400 }, () => paragraph("é".repeat(1000))).join("")
    const refused = await word(docx(body), 100_000).catch((e: any) => e)
    expect(refused.code).toBe("tooMuchText")
    expect(refused.detail.share).toBeGreaterThan(0)
    expect(refused.detail.share).toBeLessThanOrEqual(1)
  })

  test("numbers are written as lists write them", () => {
    expect([
      numeral(4, "upperRoman"),
      numeral(1994, "lowerRoman"),
      numeral(28, "lowerLetter"),
      numeral(3, "decimalZero"),
      numeral(3, "chosung")
    ]).toEqual(["IV", "mcmxciv", "bb", "03", "3"])
  })
})

// Each of these once read as another number, or as none.
const fraction = (above: string, below: string, more = "") =>
  `<m:f><m:fPr>${more}<m:ctrlPr><w:rPr/></m:ctrlPr></m:fPr><m:num>${above}</m:num><m:den>${below}</m:den></m:f>`
const power = (base: string, above: string) => `<m:sSup><m:e>${base}</m:e><m:sup>${above}</m:sup></m:sSup>`
const maths = (text: string) => `<m:r><m:t>${text}</m:t></m:r>`
const equations: ReadonlyArray<readonly [string, string, boolean?]> = [
  [fraction(maths("3"), maths("4")), "(3)/(4)"],
  [power(maths("10"), maths("6")), "10^(6)"],
  [`${maths("1")}${fraction(maths("1"), maths("2"))}${maths("5")}`, "1 (1)/(2) 5"],
  [`${maths("E=m")}${power(maths("c"), maths("2"))}`, "E=mc^(2)"],
  [power(fraction(maths("a"), maths("b")), maths("-2")), "((a)/(b))^(-2)"],
  [maths("𝑥=𝟏𝟎"), "x=10"],
  [fraction(maths("5"), maths("2"), `<m:type m:val="noBar"/>`), "[equation left out]", true],
  [`<m:rad><m:deg/><m:e>${maths("9")}</m:e></m:rad>`, "[equation left out]", true],
  [`<m:sSub><m:e>${maths("1")}</m:e><m:sub>${maths("2")}</m:sub></m:sSub>`, "[equation left out]", true]
]

describe("numbers in Word", () => {
  const text = async (body: string, extras = {}) => (await word(docx(body, extras))).text
  const field = (code: string, result?: string, data = "") =>
    `<w:r><w:fldChar w:fldCharType="begin">${data && `<w:ffData>${data}</w:ffData>`}</w:fldChar></w:r><w:r><w:instrText> ${code} </w:instrText></w:r>${result === undefined ? "" : `<w:r><w:fldChar w:fldCharType="separate"/></w:r>${run(result)}`}<w:r><w:fldChar w:fldCharType="end"/></w:r>`

  test.each(equations)("an equation keeps its shape or is left out: %s", async (inside, expected, out = false) => {
    const read = await word(docx(paragraph(`${run("is")}<m:oMath>${inside}</m:oMath>${run("so")}`)))
    expect(read).toEqual({ text: `is ${expected} so`, partial: false, notes: out ? ["equations"] : [] })
  })

  test("a very long equation takes time in step with its length", async () => {
    const equation = (parts: number) =>
      docx(paragraph(`<m:oMath>${fraction(maths("3"), maths("4")).repeat(parts)}</m:oMath>`))
    expect((await word(equation(100), 2_000_000)).text).toStartWith("(3)/(4) (3)/(4) ")
    await expectWorkInStep(25_000, equation, (file) => word(file, 2_000_000))
  })

  test("an equation that is no paragraph's own keeps its place", async () => {
    const one = (inside: string) => `<m:oMathPara><m:oMathParaPr/><m:oMath>${inside}</m:oMath></m:oMathPara>`
    const body = [paragraph("a"), one(power(maths("10"), maths("6"))), one(`<m:rad><m:e>${maths("9")}</m:e></m:rad>`)]
    const read = await word(docx(`${body.join("")}${paragraph("b")}`))
    expect(read).toEqual({
      text: "a\n\n10^(6)\n\n[equation left out]\n\nb",
      partial: false,
      notes: ["equations"]
    })
  })

  test("equations of older kinds are left out", async () => {
    const object = `<w:r><w:object><o:OLEObject ProgID="Equation.3"/></w:object></w:r>`
    const body = paragraph(`${run("1")}${field("EQ \\f(1,2)")}${run(" or 1")}${object}`)
    expect(await word(docx(body))).toEqual({
      text: "1 [equation left out] or 1 [equation left out]",
      partial: false,
      notes: ["equations"]
    })
  })

  const up = `<w:vertAlign w:val="superscript"/>`
  const down = `<w:vertAlign w:val="subscript"/>`
  test.each([
    ["10", up, "6", " m", "10^(6) m"],
    ["10", `<w:rStyle w:val="Up"/>`, "6", "", "10^(6)"],
    ["10", `<w:position w:val="12"/>`, "6", "", "10^(6)"],
    ["10", `<w:rStyle w:val="Up"/><w:vertAlign w:val="baseline"/>`, "6", "", "106"],
    ["on the 1", up, "st", " of May", "on the 1st of May"],
    ["LocalBase", up, "TM", "", "LocalBase™"],
    ["Osprey", up, "2", ", a boat", "Osprey^(2), a boat"],
    ["Osprey", up, "(2)", "", "Osprey^(2)"],
    ["Osprey", up, "[2][3]", "", "Osprey[2][3]"],
    ["H", down, "2", "O", "H2O"],
    ["Fe(OH)", down, "3", "", "Fe(OH)3"],
    ["log", down, "2", "8", "log_(2)8"],
    ["10", down, "2", "", "10_(2)"],
    ["", up, "all of it", "", "all of it"]
  ])("raised and lowered text: %s, %s%s%s", async (before, look, moved, after, expected) => {
    const styles = `<w:styles xmlns:w="w"><w:style w:type="character" w:styleId="Up"><w:rPr>${up}</w:rPr></w:style></w:styles>`
    const body = paragraph(`${run(before)}${run(moved.slice(0, 1), look)}${run(moved.slice(1), look)}${run(after)}`)
    expect(await text(body, { more: [{ name: "word/styles.xml", content: styles }] })).toBe(expected)
  })

  test("symbols are what their font shows", async () => {
    const symbolFont = `<w:rFonts w:ascii="Symbol" w:hAnsi="Symbol"/>`
    const body = paragraph(
      `${run("3")}<w:r><w:sym w:font="Symbol" w:char="F0B4"/></w:r>${run("4 = 12, 5 ")}${run("m", symbolFont)}${run("g ")}${run("\uf0b3", symbolFont)}${run(" 2")}${field(`SYMBOL 180 \\f "Symbol"`)}${run("2")}`
    )
    expect(await text(body)).toBe("3×4 = 12, 5 μg ≥ 2×2")
  })

  test("a symbol nobody knows can be seen", async () => {
    const sym = (font: string, char: string) => `<w:r><w:sym w:font="${font}" w:char="${char}"/></w:r>`
    const old = run("\uf078", `<w:rFonts w:ascii="Wingdings" w:hAnsi="Wingdings"/>`)
    const body = paragraph(
      `${sym("Wingdings", "F078")}${run(" Yes ")}${sym("Wingdings", "F072")}${run(" No ")}${old}${sym("Wingdings", "F036")}${sym("Webdings", "F036")}${sym("Wingdings 3", "F036")}`
    )
    expect(await text(body)).toBe("☒ Yes ☐ No ☒\ufffd\ufffd\ufffd")
  })

  test("the fields of old forms are read", async () => {
    const box = (inside: string) => field("FORMCHECKBOX", undefined, `<w:checkBox><w:sizeAuto/>${inside}</w:checkBox>`)
    const list = (inside: string, result?: string) =>
      field(
        "FORMDROPDOWN",
        result,
        `<w:ddList>${inside}<w:listEntry w:val="red"/><w:listEntry w:val="blue"/></w:ddList>`
      )
    const body = [
      paragraph(
        `${box("")}${run(" a ")}${box("<w:checked/>")}${run(" b ")}${box(`<w:default w:val="1"/>`)}${run(" c ")}${box(`<w:default w:val="1"/><w:checked w:val="0"/>`)}`
      ),
      paragraph(`${list("")}${run(", ")}${list(`<w:result w:val="1"/>`)}${run(", ")}${list("", "red")}`),
      paragraph(field("FORMTEXT", "typed", "<w:textInput/>"))
    ].join("")
    expect(await text(body)).toBe("☐ a ☒ b ☒ c ☐\n\nred, blue, red\n\ntyped")
  })

  test("an item with no text still counts, unless it is hidden or deleted", async () => {
    const list = `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>`
    const picture = paragraph("<w:r><w:drawing/></w:r>", list)
    const hidden = paragraph("<w:r/>", `${list}<w:rPr><w:vanish/></w:rPr>`)
    const deleted = `<w:tbl><w:tr><w:trPr><w:del/></w:trPr><w:tc>${item("gone")}</w:tc></w:tr></w:tbl>`
    expect(await text(`${item("one")}${picture}${picture}${hidden}${deleted}${item("four")}`)).toBe("1. one\n4. four")
  })

  test("an item that was deleted with all of its text doesn't count, and headers count for themselves", async () => {
    const list = `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>`
    const deleted = `<w:p><w:pPr>${list}<w:rPr><w:del/></w:rPr></w:pPr><w:del><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>`
    const header = `<w:hdr xmlns:w="w">${item("top")}</w:hdr>`
    const more = [{ name: "word/header1.xml", content: header }]
    expect(await text([item("one"), deleted, "<w:p/>", item("two")].join(""), { header: "", more })).toBe(
      "1. one\n2. two\n\nHeaders and footers:\n1. top"
    )
  })

  test("a paragraph that is only there to end a section isn't counted, but one with a picture is", async () => {
    const list = `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>`
    const end = (inside: string) => `<w:p><w:pPr>${list}<w:sectPr/></w:pPr>${inside}</w:p>`
    const body = [item("one"), end(""), item("two"), end("<w:r><w:drawing/></w:r>"), item("four"), end(run("five"))]
    expect(await text(body.join(""))).toBe("1. one\n2. two\n4. four\n5. five")
  })

  test("levels start again, and are written, as their list says", async () => {
    const level = (n: number, format: string, text: string, more = "") =>
      `<w:lvl w:ilvl="${n}"><w:start w:val="1"/><w:numFmt w:val="${format}"/>${more}<w:lvlText w:val="${text}"/></w:lvl>`
    const numbering = `<w:numbering xmlns:w="w"><w:abstractNum w:abstractNumId="0">${level(0, "upperRoman", "%1.", `<w:pStyle w:val="One"/>`)}${level(1, "decimal", "%1.%2", `<w:lvlRestart w:val="0"/><w:pStyle w:val="Two"/><w:isLgl/>`)}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`
    const list = `<w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr>`
    const styles = `<w:styles xmlns:w="w"><w:style w:styleId="One">${list}</w:style><w:style w:styleId="Two"><w:basedOn w:val="One"/></w:style></w:styles>`
    const more = [
      { name: "word/numbering.xml", content: numbering },
      { name: "word/styles.xml", content: styles }
    ]
    const body = ["One", "Two", "One", "Two"].map((style) => paragraph("x", `<w:pStyle w:val="${style}"/>`)).join("")
    expect(await text(body, { more })).toBe("I. x\n  1.1 x\nII. x\n  2.2 x")
  })

  test("a row that starts further in keeps its columns", async () => {
    const rows = `<w:tr><w:tc>${paragraph("a")}</w:tc><w:tc>${paragraph("b")}</w:tc></w:tr><w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr><w:tc>${paragraph("2")}</w:tc></w:tr>`
    expect(await text(`<w:tbl>${rows}</w:tbl>`)).toBe("| a | b |\n| --- | --- |\n|  | 2 |")
  })

  test("text that a style hides is left out", async () => {
    const styles = `<w:styles xmlns:w="w"><w:style w:styleId="Off"><w:rPr><w:vanish/></w:rPr></w:style><w:style w:styleId="Too"><w:basedOn w:val="Off"/></w:style><w:style w:styleId="On"><w:basedOn w:val="Off"/><w:rPr><w:vanish w:val="0"/></w:rPr></w:style></w:styles>`
    const body = [
      paragraph(run("gone"), `<w:pStyle w:val="Too"/>`),
      paragraph("kept", `<w:pStyle w:val="On"/>`),
      paragraph(`${run("a")}${run("gone", `<w:rStyle w:val="Off"/>`)}${run("b")}`)
    ].join("")
    expect(await text(body, { more: [{ name: "word/styles.xml", content: styles }] })).toBe("kept\n\nab")
  })

  test("a field's code over several paragraphs is left out, and one that never ends is told of", async () => {
    const mark = (type: string) => `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`
    const code = [paragraph(`${run("a")}${mark("begin")}`), paragraph(`${field("PAGE", "code")}`)]
    const rest = paragraph(`${mark("separate")}${run("b")}${mark("end")}`)
    expect(await word(docx([...code, rest].join("")))).toEqual({ text: "a\n\nb", partial: false, notes: [] })
    expect(await word(docx(code.join("")))).toEqual({ text: "a", partial: true, notes: [] })
  })

  test.each([
    [
      `${run("Harbour Trust\tPage ")}${field("PAGE", "3")}${run(" of ")}${field("NUMPAGES", "9")}`,
      "Harbour Trust\tPage  of"
    ],
    [`<w:fldSimple w:instr=" PAGE ">${run("3")}</w:fldSimple>${run(" | Harbour 2")}`, "| Harbour 2"],
    [`${run("Page ")}${field("PAGE", "3")}${run(" of ")}${field("NUMPAGES", "9")}`, ""],
    [`${run("- ")}${field("PAGE", "3")}${run(" -")}`, ""],
    [`${run("Printed ")}${field("DATE", "14 May")}`, "Printed 14 May"],
    // What is typed beside it stays as it is.
    [`${run("12 - 01 - 2015")}`, "12 - 01 - 2015"],
    [
      `${run("355 Attachment 3:")}${field("PAGE", "1")}${run("\t\t12 - 01 - 2015")}`,
      "355 Attachment 3:\t\t12 - 01 - 2015"
    ],
    [`${run("Appendix 4-")}${field("PAGE", "1")}${run("\t2026 edition")}`, "Appendix 4-\t2026 edition"],
    [`${run("Part 4")}${field("PAGE", "1")}${run("2026")}`, "Part 4 2026"],
    [
      `${field("PAGE", "1")}${run(" vom ")}${field("NUMPAGES", "2")}${run("   /   07.03.2020 13:20:47")}`,
      "vom    /   07.03.2020 13:20:47"
    ],
    [`${run("Page ")}${field("PAGE", "1")}${run(" / 14 May 2026")}`, "Page  / 14 May 2026"],
    [`${run("Seite ")}${field("PAGE", "1")}${run(" von 12.5 kg")}`, "Seite  von 12.5 kg"]
  ])("the numbers of pages aren't read from a header: %#", async (inside, expected) => {
    const header = `<w:hdr xmlns:w="w">${paragraph(inside)}</w:hdr>`
    const more = [{ name: "word/header1.xml", content: header }]
    expect(await text(paragraph("x"), { header: "", more })).toBe(
      expected ? `x\n\nHeaders and footers:\n${expected}` : "x"
    )
  })
})

describe("Excel", () => {
  test("sheets come in the workbook's order with the cells that hold something, and hidden ones are named", async () => {
    const { file, texts } = await sections(
      xlsx([
        { name: "Boats & co", data: [["Boat", "Length"], [], ["Osprey | two\nmasts", 12.5, null, true]] },
        { name: "Rates", state: "veryHidden", data: [[0.30000000000000004]] },
        { name: "Blank", data: "" }
      ]),
      "xlsx"
    )
    expect([file.names, file.hidden]).toEqual([["Boats & co", "Rates", "Blank"], [2]])
    expect(texts.map(({ text }) => text)).toEqual([
      "| | A | B | D |\n| --- | --- | --- | --- |\n| 1 | Boat | Length |  |\n| 3 | Osprey \\| two masts | 12.5 | TRUE |",
      "| | A |\n| --- | --- |\n| 1 | 0.3 |",
      ""
    ])
  })

  test("every kind of cell is read as what it shows", async () => {
    const cells = [
      `<c t="s"><v>0</v></c><c t="s"><v>1</v></c><c t="e"><v>#DIV/0!</v></c><c t="b"><v>0</v></c>`,
      `<c t="str"><f>A1&amp;"x"</f><v>made</v></c><c><f>1+1</f><v>2</v></c><c><f>SUM(A1:A2)</f></c><c t="str"><f>""</f><v></v></c>`,
      `<c s="1"><v>45351</v></c><c s="2"><v>45351.604166666664</v></c><c s="3"><v>0.125</v></c><c s="4"><v>0.75</v></c>`,
      `<c s="5"><v>1.5</v></c><c s="6"><v>45351</v></c><c s="7"><v>12</v></c><c t="d" s="1"><v>2024-02-29T00:00:00</v></c>`
    ]
    const data = cells.map((row) => `<row>${row}</row>`).join("")
    const strings = ["plain_x000D_", `<r><t>rich </t></r><r><t>text</t></r><rPh><t>phonetic</t></rPh>`]
    const { texts } = await sections(xlsx([{ name: "A", data }], { strings }), "xlsx")
    expect(texts[0].text.split("\n").slice(2)).toEqual([
      "| 1 | plain | rich text | #DIV/0! | FALSE |",
      "| 2 | made | 2 | =SUM(A1:A2) (no saved result) |  |",
      "| 3 | 2024-02-29 | 2024-02-29 14:30 | 12.5% | 18:00 |",
      "| 4 | 36:00:00 | 2024-02-29 | 12 | 2024-02-29 |"
    ])
    expect(texts[0].notes).toEqual(["unsaved"])
  })

  test("a cell's text is found by its number, and one that isn't there is told of", async () => {
    const data = `<row><c t="s"><v>1 </v></c><c t="s"><v>7</v></c><c t="s"><v>length</v></c></row>`
    const { texts } = await sections(xlsx([{ name: "A", data }], { strings: ["no", "yes"] }), "xlsx")
    expect(texts[0].text).toEndWith("| 1 | yes | (missing text) | (missing text) |")
    expect(texts[0].partial).toBe(true)
  })

  test("raised, lowered and symbol text in a cell is marked", async () => {
    const rich = (look: string, text: string) =>
      `<r><t>10</t></r><r><rPr>${look}</rPr><t>${text}</t></r><r><t> g</t></r>`
    const up = rich(`<vertAlign val="superscript"/>`, "6")
    const data = `<row><c t="s"><v>0</v></c><c t="inlineStr"><is>${up}</is></c><c t="s"><v>1</v></c></row>`
    const { texts } = await sections(
      xlsx([{ name: "A", data }], { strings: [up, rich(`<rFont val="Symbol"/>`, "m")] }),
      "xlsx"
    )
    expect(texts[0].text).toEndWith("| 1 | 10^(6) g | 10^(6) g | 10μ g |")
  })

  test.each([
    [0.021472222222222222, "mm:ss.0", "00:30:55.2"],
    [1.25 / 86_400, "[s].00", "0:00:01.25"],
    [1.25 / 86_400, "ss.000", "00:00:01.250"],
    [59.96 / 86_400, "mm:ss.0", "00:01:00.0"],
    [45351.50001446759, "yyyy-mm-dd hh:mm:ss.000", "2024-02-29 12:00:01.250"],
    [1.25 / 86_400, "h:mm:ss", "00:00:01"],
    [1234, "00000", "01234"],
    [-1234.5, "00000", "-1234.5"],
    [-1234.5, "#,##0_);(#,##0)", "-1234.5"],
    [1.5, "# ?/?", "1.5"],
    [123456789012345, "0", "123456789012345"],
    [1e21, "0", "1e+21"]
  ])("%d as %s", (value, format, expected) => {
    expect(shown(`${value}`, formatOf(format), false)).toBe(expected)
  })

  test("Excel's own format for tenths of a second keeps them", async () => {
    const styles = `<styleSheet><cellXfs><xf numFmtId="47"/></cellXfs></styleSheet>`
    const more = [{ name: "xl/styles.xml", content: styles }]
    const data = `<row><c><v>0.021472222222222222</v></c></row>`
    expect((await sections(xlsx([{ name: "A", data }], { more }), "xlsx")).texts[0].text).toContain("00:30:55.2")
  })

  test("odd number formats take time in step with their length", () =>
    expectWorkInStep(100_000, (length) => "[".repeat(length), formatOf))

  test("a row that doesn't say which it is goes by its cells", async () => {
    const data = `<row><c r="A5"><v>1</v></c><c r="B5"><v>2</v></c></row><row><c><v>3</v></c></row><row r="9"><c r="A9"><v>4</v></c></row>`
    const { texts } = await sections(xlsx([{ name: "A", data }]), "xlsx")
    expect(texts[0].text.split("\n").slice(2)).toEqual(["| 5 | 1 | 2 |", "| 6 | 3 |  |", "| 9 | 4 |  |"])
    const far = await open(xlsx([{ name: "A", data: `<row><c r="A1048577"/></row>` }]), "xlsx")
    expect(await code(far.read(1, ROOM))).toBe("damaged")
  })

  test("modules of macros aren't sheets, and charts are told of", async () => {
    const relations = (type: string, target: string) =>
      `<Relationships><Relationship Id="rId1" Type="x/${type}" Target="${target}"/></Relationships>`
    const sheet = `<worksheet xmlns:r="r"><sheetData><row><c><v>1</v></c></row></sheetData><drawing r:id="rId1"/></worksheet>`
    const more = [
      {
        name: "xl/workbook.xml",
        content: `<workbook xmlns:r="r"><sheets><sheet name="Module1" state="veryHidden" r:id=""/><sheet name="A" r:id="rId3"/></sheets></workbook>`
      },
      { name: "xl/worksheets/sheet1.xml", content: sheet },
      { name: "xl/worksheets/_rels/sheet1.xml.rels", content: relations("drawing", "../drawings/drawing1.xml") },
      { name: "xl/drawings/_rels/drawing1.xml.rels", content: relations("chart", "../charts/chart1.xml") }
    ]
    const { file, texts } = await sections(xlsx([{ name: "A", data: "" }], { more }), "xlsx")
    expect([file.names, file.hidden, texts[0].notes]).toEqual([["A"], [], ["charts"]])
  })

  test("dates count from 1900, with the day that never was, or from 1904", async () => {
    const date = { date: true }
    expect([1, 59, 60, 61, 45351].map((n) => shown(`${n}`, date, false))).toEqual([
      "1900-01-01",
      "1900-02-28",
      "1900-02-29",
      "1900-03-01",
      "2024-02-29"
    ])
    expect([0, 43889].map((n) => shown(`${n}`, date, true))).toEqual(["1904-01-01", "2024-02-29"])
    expect([-1, 1e9].map((n) => shown(`${n}`, date, false))).toEqual(["-1", "1000000000"])
    const { texts } = await sections(
      xlsx([{ name: "A", data: `<row><c s="1"><v>43889</v></c></row>` }], { from1904: true }),
      "xlsx"
    )
    expect(texts[0].text).toContain("2024-02-29")
  })

  test.each([
    ["yyyy-mm-dd", { date: true, time: false }],
    ["mmm", { date: true, time: false }],
    ["mm:ss.0", { date: false, time: true }],
    ["dd/mm/yyyy h:mm AM/PM", { date: true, time: true }],
    ['"day "0', undefined],
    ["[Red]\\d0;yyyy", undefined],
    ["General", undefined],
    ["0.00E+00", undefined],
    ["0.0%", "percent"],
    ["[$-409]d-mmm", { date: true, time: false }]
  ])("the number format %s", (format, expected) => {
    const read = formatOf(format)
    expect(read?.date === undefined ? read : { date: read.date, time: read.time }).toEqual(expected as any)
  })

  test("columns have Excel's letters", () => {
    expect([1, 26, 27, 702, 703, 16_384].map(columnLetters)).toEqual(["A", "Z", "AA", "ZZ", "AAA", "XFD"])
  })

  test("a sheet that is mostly empty is a list of cells", async () => {
    const data = Array.from(
      { length: 50 },
      (_, i) => `<row r="${i * 1000 + 1}"><c r="${columnLetters(i * 100 + 1)}${i * 1000 + 1}"><v>${i}</v></c></row>`
    ).join("")
    const { texts } = await sections(xlsx([{ name: "A", data }]), "xlsx")
    expect(texts[0].text).toStartWith("A1: 0\nCW1001: 1\n")
    expect((await sections(sparseXlsx(), "xlsx")).texts[0].text).toBe(
      "| | A | XFD |\n| --- | --- | --- |\n| 1 | 1 |  |\n| 1048576 |  | the far corner |"
    )
  })

  test("a million shared strings are read, and too many rows are refused with the row that didn't fit", async () => {
    expect((await sections(await sharedStringsXlsx(), "xlsx")).texts[0].text).toContain("the last string")
    const file = await open(
      xlsx([{ name: "A", data: Array.from({ length: 5000 }, (_, i) => [i, "a word or two"]) }]),
      "xlsx"
    )
    const refused = await file.read(1, 50_000).catch((e: any) => e)
    expect([refused.code, refused.detail.row > 1000 && refused.detail.row < 3000]).toEqual(["tooMuchText", true])
  }, 20_000)

  test("a place that no sheet has is refused", async () => {
    for (const data of [`<row r="1048577"/>`, `<row><c r="XFE1"/></row>`, `<row r="0"/>`]) {
      const file = await open(xlsx([{ name: "A", data }]), "xlsx")
      expect(await code(file.read(1, ROOM))).toBe("damaged")
    }
  })
})

describe("PowerPoint", () => {
  test("slides come in order with their title first, points, tables and notes, and hidden ones are told of", async () => {
    const points = shape(
      `Open\n<a:p><a:pPr lvl="1"/><a:r><a:t>slowly</a:t></a:r></a:p>\n<a:p><a:pPr><a:buNone/></a:pPr><a:r><a:t>plain</a:t></a:r></a:p>`,
      ""
    )
    const numbered = shape(
      `<a:p><a:pPr><a:buAutoNum type="arabicPeriod"/></a:pPr><a:r><a:t>one</a:t></a:r></a:p>\n<a:p><a:pPr><a:buAutoNum type="arabicPeriod"/></a:pPr><a:r><a:t>two</a:t></a:r></a:p>`
    )
    const { texts } = await sections(
      pptx([
        {
          shapes: `${points}${shape("Harbour\nplan", "title")}${shape("14 May", "dt")}${shape("7", "sldNum")}`,
          notes: "Say hello.\nWave."
        },
        {
          shapes: `<p:grpSp>${numbered}</p:grpSp>${slideTable([
            ["Boat", "Length"],
            ["Osprey", "12"]
          ])}`,
          hidden: true
        },
        { shapes: `<p:pic/>` }
      ]),
      "pptx"
    )
    expect(texts.map(({ text, hidden }) => [text, hidden])).toEqual([
      ["# Harbour plan\n\n- Open\n  - slowly\nplain\n\nSpeaker notes:\nSay hello.\nWave.", false],
      ["1. one\n2. two\n\n| Boat | Length |\n| --- | --- |\n| Osprey | 12 |", true],
      ["", false]
    ])
  })

  test("the deck's sections don't make its slides come twice", async () => {
    const list = (prefix: string) => `<${prefix}:sldIdLst><${prefix}:sldId id="256" r:id="rId1"/></${prefix}:sldIdLst>`
    const content = `<p:presentation xmlns:p="p" xmlns:p14="p14" xmlns:r="r">${list("p")}<p:extLst><p:ext><p14:sectionLst><p14:section>${list("p14")}</p14:section></p14:sectionLst></p:ext></p:extLst></p:presentation>`
    const more = [{ name: "ppt/presentation.xml", content }]
    expect((await open(pptx([{ shapes: shape("x") }], { more }), "pptx")).count).toBe(1)
  })

  const line = (inside: string) => shape(`<a:p>${inside}</a:p>`)
  const words = (text: string, look = "") => `<a:r><a:rPr${look}</a:rPr><a:t>${text}</a:t></a:r>`
  test.each([
    [`${words("10", ">")}${words("6", ` baseline="30000">`)}${words(" m", ">")}`, "10^(6) m"],
    [
      `${words("1", ">")}${words("st", ` baseline="30000">`)}${words(", H", ">")}${words("2", ` baseline="-25000">`)}${words("O", ">")}`,
      "1st, H2O"
    ],
    [
      `${words("5 ", ">")}${words("m", `><a:latin typeface="Symbol"/>`)}${words("g ", ">")}${words("\uf0b3", `><a:sym typeface="Symbol"/>`)}`,
      "5 μg ≥"
    ],
    [`${words("Slide ", ">")}<a:fld type="slidenum"><a:rPr/><a:t>7</a:t></a:fld>`, "Slide"]
  ])("raised text, symbols and slide numbers: %#", async (inside, expected) => {
    expect((await sections(pptx([{ shapes: line(inside) }]), "pptx")).texts[0].text).toBe(expected)
  })

  test.each(equations)("an equation keeps its shape or is left out: %s", async (inside, expected, out = false) => {
    const { texts } = await sections(
      pptx([{ shapes: line(`${words("is", ">")}<a14:m><m:oMath>${inside}</m:oMath></a14:m>${words("so", ">")}`) }]),
      "pptx"
    )
    expect(texts[0]).toEqual({ text: `is ${expected} so`, hidden: false, notes: out ? ["equations"] : [] })
  })

  test("lists have the letters and signs they are shown with", async () => {
    const types = ["arabicPeriod", "alphaLcParenR", "alphaUcPeriod", "romanUcPeriod", "romanLcParenBoth", "arabicPlain"]
    const items = types.map(
      (type) => `<a:p><a:pPr><a:buAutoNum type="${type}" startAt="4"/></a:pPr>${words("x", ">")}</a:p>`
    )
    const texts = await Promise.all(items.map((one) => sections(pptx([{ shapes: shape(one + one) }]), "pptx")))
    expect(texts.map(({ texts }) => texts[0].text.split("\n")[1])).toEqual([
      "5. x",
      "e) x",
      "E. x",
      "V. x",
      "(v) x",
      "5 x"
    ])
  })

  test("a list that changes its start or its look starts again", async () => {
    const point = (look: string) => `<a:p><a:pPr><a:buAutoNum ${look}/></a:pPr>${words("x", ">")}</a:p>`
    const [plain, seven, letters] = [`type="arabicPeriod"`, `type="arabicPeriod" startAt="7"`, `type="alphaLcParenR"`]
    const list = shape([plain, plain, seven, seven, letters, letters].map(point).join(""))
    const { texts } = await sections(pptx([{ shapes: list }]), "pptx")
    expect(texts[0].text).toBe("1. x\n2. x\n7. x\n8. x\na) x\nb) x")
  })

  test("notes are read from a plain text box too, as LibreOffice writes them", async () => {
    const box = "<p:notes xmlns:p='p' xmlns:a='a'><p:spTree>" + shape("Wave.") + "</p:spTree></p:notes>"
    const more = [{ name: "ppt/notesSlides/notesSlide1.xml", content: box }]
    const { texts } = await sections(pptx([{ shapes: shape("x"), notes: "" }], { more }), "pptx")
    expect(texts[0].text).toBe("x\n\nSpeaker notes:\nWave.")
  })

  test("a slide that is missing doesn't take the others with it", async () => {
    const file = await open(
      pptx([{ shapes: shape("x") }, { shapes: shape("y") }], {
        more: [{ name: "ppt/slides/slide2.xml", content: "<p:sld>" }]
      }),
      "pptx"
    )
    expect([await code(file.read(1, ROOM)), (await file.read(2, ROOM)).text]).toEqual(["damaged", "y"])
  })
})
