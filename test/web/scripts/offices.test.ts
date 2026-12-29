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

  const says = (more: NonNullable<Entry["says"]>) => zip([a, { ...b, says: more }])
  test.each<[string, Uint8Array, string]>([
    [
      "a part that says it is small and isn't",
      zip([{ name: "a.xml", content: "a".repeat(1001), says: { size: 1 } }]),
      "swollen"
    ],
    ["too many entries", zip(Array.from({ length: 6 }, (_, i) => ({ name: `${i}`, content: "" }))), "swollen"],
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
    ["bytes after its end", new Uint8Array([...zip([a]), 1]), "damaged"],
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
      "Low[^1] tide[^e1] [comment 1]\n\nIn a box\n\n[^1]: at noon\n\n[^e1]: by hand\n\nComments:\n\n[comment 1] Ana: sure?\n\nHeaders and footers:\n\nHarbour Trust"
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

  test("a long run of spaces takes no time", async () => {
    const spaces = " ".repeat(500_000)
    const from = performance.now()
    const { text } = await word(docx(`${paragraph(`a${spaces}b`)}${wordTable([["x", `c${spaces}d`]])}`), 2_000_000)
    expect(text).toContain(`${spaces}b`)
    expect(performance.now() - from).toBeLessThan(2000)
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
      ["# Harbour plan\n\n- Open\n  - slowly\nplain\n\nSpeaker notes:\n\nSay hello.\nWave.", false],
      ["1. one\n2. two\n\n| Boat | Length |\n| --- | --- |\n| Osprey | 12 |", true],
      ["", false]
    ])
  })

  test("notes are read from a plain text box too, as LibreOffice writes them", async () => {
    const box = "<p:notes xmlns:p='p' xmlns:a='a'><p:spTree>" + shape("Wave.") + "</p:spTree></p:notes>"
    const more = [{ name: "ppt/notesSlides/notesSlide1.xml", content: box }]
    const { texts } = await sections(pptx([{ shapes: shape("x"), notes: "" }], { more }), "pptx")
    expect(texts[0].text).toBe("x\n\nSpeaker notes:\n\nWave.")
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
