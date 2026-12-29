// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Small Word, Excel and PowerPoint files, made here so that what each one holds can be read. */
import { crc32, deflateRawSync } from "node:zlib"

type Content = string | Uint8Array

export interface Entry {
  readonly name: string
  readonly content: Content
  /** What the archive says instead of what is so. */
  readonly says?: {
    readonly size?: number
    readonly packed?: number
    readonly crc?: number
    readonly method?: number
    readonly flags?: number
    readonly localName?: string
    /** Starts where the entry of this number does. */
    readonly at?: number
  }
  readonly store?: boolean
  /** Bytes that are packed already, and what they unpack to. */
  readonly raw?: { readonly size: number; readonly crc: number }
}

const bytesOf = (content: Content) => (typeof content === "string" ? Buffer.from(content) : Buffer.from(content))

/** Puts a ZIP archive together, with any lie an entry asks for. */
export const zip = (entries: ReadonlyArray<Entry>, { count = entries.length, comment = "" } = {}) => {
  const chunks: Array<Buffer> = []
  const central: Array<Buffer> = []
  const starts: Array<number> = []
  let at = 0
  for (const { name, content, says = {}, store, raw } of entries) {
    const data = bytesOf(content)
    const packed = store || raw ? data : deflateRawSync(data)
    const header = Buffer.alloc(26)
    header.writeUInt16LE(20, 0)
    header.writeUInt16LE(says.flags ?? 0x800, 2)
    header.writeUInt16LE(says.method ?? (store ? 0 : 8), 4)
    header.writeUInt32LE(says.crc ?? raw?.crc ?? crc32(data), 10)
    header.writeUInt32LE(says.packed ?? packed.length, 14)
    header.writeUInt32LE(says.size ?? raw?.size ?? data.length, 18)
    header.writeUInt16LE(Buffer.byteLength(name), 22)
    starts.push(at)
    const local = Buffer.concat([Buffer.from("PK\x03\x04"), header, Buffer.from(says.localName ?? name), packed])
    chunks.push(local)
    const tail = Buffer.alloc(14)
    tail.writeUInt32LE(says.at === undefined ? at : starts[says.at]!, 10)
    central.push(Buffer.concat([Buffer.from("PK\x01\x02\x14\x00"), header, tail, Buffer.from(name)]))
    at += local.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(18)
  end.writeUInt16LE(count, 4)
  end.writeUInt16LE(count, 6)
  end.writeUInt32LE(directory.length, 8)
  end.writeUInt32LE(at, 12)
  end.writeUInt16LE(comment.length, 16)
  return new Uint8Array(Buffer.concat([...chunks, directory, Buffer.from("PK\x05\x06"), end, Buffer.from(comment)]))
}

const HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`
const TYPES = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const NAMESPACES = [
  `xmlns:r="${TYPES}"`,
  `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"`,
  `xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"`
].join(" ")
const WORD = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ${NAMESPACES}`
const EXCEL = `xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ${NAMESPACES}`
const POWERPOINT = `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ${NAMESPACES}`

export const escaped = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;").replace(/>/g, "&gt;")

/** What a part refers to: [type, target], as rId1, rId2 and so on. */
type Relations = ReadonlyArray<readonly [type: string, target: string, external?: boolean]>
const relations = (list: Relations) =>
  `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list
    .map(
      ([type, target, external], i) =>
        `<Relationship Id="rId${i + 1}" Type="${TYPES}/${type}" Target="${escaped(target)}"${external ? ` TargetMode="External"` : ""}/>`
    )
    .join("")}</Relationships>`

export interface OfficeOptions {
  /** More parts, or others in place of these. */
  readonly more?: ReadonlyArray<Entry>
}

const office = (main: string, parts: Readonly<Record<string, string>>, { more = [] }: OfficeOptions = {}) => {
  const replaced = new Set(more.map(({ name }) => name))
  return zip([
    ...Object.entries({
      "[Content_Types].xml": `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
      "_rels/.rels": relations([["officeDocument", main]]),
      ...parts
    })
      .filter(([name]) => !replaced.has(name))
      .map(([name, content]) => ({ name, content })),
    ...more
  ])
}

// --- Word ------------------------------------------------------------------------------

export const run = (text: string, properties = "") =>
  `<w:r>${properties && `<w:rPr>${properties}</w:rPr>`}<w:t xml:space="preserve">${escaped(text)}</w:t></w:r>`
export const paragraph = (inside: string, properties = "") =>
  `<w:p>${properties && `<w:pPr>${properties}</w:pPr>`}${inside.startsWith("<") ? inside : run(inside)}</w:p>`
export const wordTable = (rows: ReadonlyArray<ReadonlyArray<string>>) =>
  `<w:tbl>${rows.map((row) => `<w:tr>${row.map((text) => `<w:tc>${text.startsWith("<") ? text : paragraph(text)}</w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`

const STYLES = `<w:style w:type="paragraph" w:styleId="H1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="H2"><w:name w:val="heading 2"/><w:basedOn w:val="H1"/></w:style><w:style w:type="paragraph" w:styleId="Mine"><w:name w:val="Mine"/><w:basedOn w:val="H2"/></w:style>`
const level = (n: number, format: string, text: string) =>
  `<w:lvl w:ilvl="${n}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/></w:lvl>`
const NUMBERING = `<w:abstractNum w:abstractNumId="0">${level(0, "decimal", "%1.")}${level(1, "lowerLetter", "(%2)")}${level(2, "lowerRoman", "%1.%2.%3")}</w:abstractNum><w:abstractNum w:abstractNumId="1">${level(0, "bullet", "\uf0b7")}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num><w:num w:numId="3"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="5"/></w:lvlOverride></w:num>`

/** An item of list 1 (numbers), 2 (bullets) or 3 (numbers from 5). */
export const item = (text: string, list = 1, depth = 0) =>
  paragraph(text, `<w:numPr><w:ilvl w:val="${depth}"/><w:numId w:val="${list}"/></w:numPr>`)

const notes = (kind: string, texts: ReadonlyArray<string>) =>
  `${HEAD}<w:${kind}s ${WORD}><w:${kind} w:id="-1" w:type="separator">${paragraph("separator")}</w:${kind}>${texts
    .map((text, i) => `<w:${kind} w:id="${i + 1}" w:author="Ana">${paragraph(text)}</w:${kind}>`)
    .join("")}</w:${kind}s>`

export interface WordExtras extends OfficeOptions {
  readonly footnotes?: ReadonlyArray<string>
  readonly endnotes?: ReadonlyArray<string>
  readonly comments?: ReadonlyArray<string>
  readonly header?: string
}

/** A Word document with this in its body. A text without tags is one paragraph a line. */
export const docx = (
  body: string,
  { footnotes = [], endnotes = [], comments = [], header, ...options }: WordExtras = {}
) => {
  const inside = body.startsWith("<")
    ? body
    : body
        .split("\n")
        .map((line) => paragraph(line))
        .join("")
  const section = header === undefined ? "" : `<w:sectPr><w:headerReference w:type="default" r:id="rId6"/></w:sectPr>`
  return office(
    "word/document.xml",
    {
      "word/document.xml": `${HEAD}<w:document ${WORD}><w:body>${inside}${section}</w:body></w:document>`,
      "word/_rels/document.xml.rels": relations([
        ["styles", "styles.xml"],
        ["numbering", "numbering.xml"],
        ["footnotes", "footnotes.xml"],
        ["endnotes", "/word/endnotes.xml"],
        ["comments", "comments.xml"],
        ["header", "header1.xml"],
        ["image", "https://elsewhere.invalid/picture.png", true]
      ]),
      "word/styles.xml": `${HEAD}<w:styles ${WORD}>${STYLES}</w:styles>`,
      "word/numbering.xml": `${HEAD}<w:numbering ${WORD}>${NUMBERING}</w:numbering>`,
      "word/footnotes.xml": notes("footnote", footnotes),
      "word/endnotes.xml": notes("endnote", endnotes),
      "word/comments.xml": notes("comment", comments),
      "word/header1.xml": `${HEAD}<w:hdr ${WORD}>${paragraph(header ?? "")}</w:hdr>`
    },
    options
  )
}

// --- Excel -----------------------------------------------------------------------------

export interface Sheet {
  readonly name: string
  readonly state?: "hidden" | "veryHidden"
  /** What is in sheetData, or rows of cells from A1 on. */
  readonly data: string | ReadonlyArray<ReadonlyArray<string | number | boolean | null>>
}

const column = (n: number): string =>
  n > 26 ? column(Math.floor((n - 1) / 26)) + column(((n - 1) % 26) + 1) : String.fromCharCode(64 + n)

const cellOf = (value: string | number | boolean | null, at: string) => {
  if (value === null) return ""
  if (typeof value === "number") return `<c r="${at}"><v>${value}</v></c>`
  if (typeof value === "boolean") return `<c r="${at}" t="b"><v>${Number(value)}</v></c>`
  return `<c r="${at}" t="inlineStr"><is><t>${escaped(value)}</t></is></c>`
}
const sheetData = (data: Sheet["data"]) =>
  typeof data === "string"
    ? data
    : data
        .map(
          (row, y) =>
            `<row r="${y + 1}">${row.map((value, x) => cellOf(value, `${column(x + 1)}${y + 1}`)).join("")}</row>`
        )
        .join("")

/** Cell styles 0 to 8: plain, date, date and time, percent, h:mm, [h]:mm, a date of its own, money and text that looks like a date's. */
const NUMBER_FORMATS = `<numFmts count="4"><numFmt numFmtId="164" formatCode="[$-409]d\\ mmmm\\ yyyy;@"/><numFmt numFmtId="165" formatCode="[h]:mm"/><numFmt numFmtId="166" formatCode="[Red]&quot;days &quot;#,##0.00"/></numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs>${[0, 14, 22, 10, 20, 165, 164, 166].map((id) => `<xf numFmtId="${id}"/>`).join("")}</cellXfs>`

export const xlsx = (
  sheets: ReadonlyArray<Sheet>,
  {
    strings = [],
    from1904 = false,
    ...options
  }: OfficeOptions & { strings?: ReadonlyArray<string>; from1904?: boolean } = {}
) =>
  office(
    "xl/workbook.xml",
    {
      "xl/workbook.xml": `${HEAD}<workbook ${EXCEL}><workbookPr date1904="${from1904}"/><sheets>${sheets
        .map(
          ({ name, state }, i) =>
            `<sheet name="${escaped(name)}" sheetId="${i + 7}"${state ? ` state="${state}"` : ""} r:id="rId${i + 3}"/>`
        )
        .join("")}</sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": relations([
        ["styles", "styles.xml"],
        ["sharedStrings", "sharedStrings.xml"],
        // Not in the workbook's order.
        ...sheets.map((_, i) => ["worksheet", `worksheets/sheet${sheets.length - i}.xml`] as const)
      ]),
      "xl/styles.xml": `${HEAD}<styleSheet ${EXCEL}>${NUMBER_FORMATS}</styleSheet>`,
      "xl/sharedStrings.xml": `${HEAD}<sst ${EXCEL}>${strings.map((s) => `<si>${s.startsWith("<") ? s : `<t>${escaped(s)}</t>`}</si>`).join("")}</sst>`,
      ...Object.fromEntries(
        sheets.map(({ data }, i) => [
          `xl/worksheets/sheet${sheets.length - i}.xml`,
          `${HEAD}<worksheet ${EXCEL}><dimension ref="A1:XFD1048576"/><sheetData>${sheetData(data)}</sheetData></worksheet>`
        ])
      )
    },
    options
  )

// --- PowerPoint --------------------------------------------------------------------------

const slideText = (text: string) =>
  text
    .split("\n")
    .map((line) => (line.startsWith("<") ? line : `<a:p><a:r><a:t>${escaped(line)}</a:t></a:r></a:p>`))
    .join("")

/** A shape with one paragraph a line. `type` is its placeholder's. */
export const shape = (text: string, type?: string) =>
  `<p:sp><p:nvSpPr><p:nvPr>${type === undefined ? "" : `<p:ph${type && ` type="${type}"`}/>`}</p:nvPr></p:nvSpPr><p:txBody><a:bodyPr/>${slideText(text)}</p:txBody></p:sp>`
export const slideTable = (rows: ReadonlyArray<ReadonlyArray<string>>) =>
  `<p:graphicFrame><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl>${rows
    .map((row) => `<a:tr>${row.map((text) => `<a:tc><a:txBody>${slideText(text)}</a:txBody></a:tc>`).join("")}</a:tr>`)
    .join("")}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`

export interface Slide {
  readonly shapes: string
  readonly notes?: string
  readonly hidden?: boolean
}

export const pptx = (slides: ReadonlyArray<Slide>, options?: OfficeOptions) => {
  const parts: Record<string, string> = {
    "ppt/presentation.xml": `${HEAD}<p:presentation ${POWERPOINT}><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join("")}</p:sldIdLst></p:presentation>`,
    // Not in the order they are shown in.
    "ppt/_rels/presentation.xml.rels": relations(
      slides.map((_, i) => ["slide", `slides/slide${slides.length - i}.xml`])
    )
  }
  for (const [i, { shapes, notes, hidden }] of slides.entries()) {
    const n = slides.length - i
    parts[`ppt/slides/slide${n}.xml`] =
      `${HEAD}<p:sld ${POWERPOINT}${hidden ? ` show="0"` : ""}><p:cSld><p:spTree>${shapes}</p:spTree></p:cSld></p:sld>`
    if (notes === undefined) continue
    parts[`ppt/slides/_rels/slide${n}.xml.rels`] = relations([["notesSlide", `../notesSlides/notesSlide${n}.xml`]])
    parts[`ppt/notesSlides/notesSlide${n}.xml`] =
      `${HEAD}<p:notes ${POWERPOINT}><p:cSld><p:spTree>${shape("7", "sldNum")}${shape(notes, "body")}</p:spTree></p:cSld></p:notes>`
  }
  return office("ppt/presentation.xml", parts, options)
}

// --- what isn't one of these ---------------------------------------------------------------

/** The container of Office's old files, and of new ones with a password, with a stream of this name. */
export const oldContainer = (stream: string) => {
  const bytes = new Uint8Array(4096)
  bytes.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
  bytes.set(Buffer.from(stream, "utf16le"), 1024 + 128)
  return bytes
}

/** `size` bytes of `unit` again and again, packed without ever being whole in memory here. */
const swollen = async (name: string, before: string, unit: string, times: number, after: string): Promise<Entry> => {
  const { createDeflateRaw } = await import("node:zlib")
  const packer = createDeflateRaw({ level: 9 })
  const chunks: Array<Buffer> = []
  packer.on("data", (chunk: Buffer) => chunks.push(chunk))
  const ended = new Promise((done) => packer.on("end", done))
  let size = 0
  let crc = 0
  const put = async (text: Buffer) => {
    size += text.length
    crc = crc32(text, crc)
    if (!packer.write(text)) await new Promise<void>((done) => packer.once("drain", () => done()))
  }
  await put(Buffer.from(before))
  const each = Math.max(1, Math.floor((1 << 20) / unit.length))
  const block = Buffer.from(unit.repeat(each))
  for (let left = times; left > 0; left -= each) await put(left >= each ? block : Buffer.from(unit.repeat(left)))
  await put(Buffer.from(after))
  packer.end()
  await ended
  return { name, content: Buffer.concat(chunks), raw: { size: size >>> 0, crc } }
}

const sheet = (inside: string, times: number) =>
  swollen("xl/worksheets/sheet1.xml", `<worksheet ${EXCEL}><sheetData>`, inside, times, "</sheetData></worksheet>")

/** A workbook of nothing but empty cells, that takes seconds to read: the most there can be in one sheet. */
export const slowXlsx = async () =>
  xlsx([{ name: "Data", data: "" }], { more: [await sheet(`<row r="1"><c r="A1"/></row>`, 9_500_000)] })

/** Files made to use up time or memory. Each is small, or as small as it can be. */
export const hostileOffices = async (): Promise<Readonly<Record<string, Uint8Array>>> => {
  const documentStart = `<w:document ${WORD}><w:body>`
  const documentEnd = "</w:body></w:document>"
  const one = [{ name: "Data", data: "" }]
  const word = async (unit: string, times: number) =>
    docx("", { more: [await swollen("word/document.xml", documentStart, unit, times, documentEnd)] })
  return {
    "bomb.docx": await word(`<w:p w:x="${" ".repeat(1000)}"/>`, 300_000),
    "deep.docx": docx("<w:sdt>".repeat(100_000)),
    "empty-tags.docx": await word("<w:p/>", 5_000_000),
    "one-tag.docx": docx(`<w:p w:x="${"x".repeat(20 << 20)}"/>`),
    "million-rows.xlsx": xlsx(one, { more: [await sheet(`<row><c s="1"/><c s="1"/></row>`, 1_048_576)] }),
    "strings.xlsx": xlsx(one, {
      more: [
        await swollen(
          "xl/sharedStrings.xml",
          `<sst ${EXCEL}>`,
          "<si><t>a shared string of forty characters.</t></si>",
          6_000_000,
          "</sst>"
        )
      ]
    }),
    "many-parts.pptx": zip(Array.from({ length: 30_000 }, (_, i) => ({ name: `ppt/${i}`, content: "", store: true })))
  }
}

/** A million shared strings, and the sheet that uses the last of them. */
export const sharedStringsXlsx = async () =>
  xlsx([{ name: "Data", data: `<row r="1"><c r="A1" t="s"><v>1000000</v></c></row>` }], {
    more: [
      await swollen(
        "xl/sharedStrings.xml",
        `<sst ${EXCEL}>`,
        "<si><t>one of a million strings</t></si>",
        1_000_000,
        "<si><t>the last string</t></si></sst>"
      )
    ]
  })

/** A cell in the first place there is and one in the last. */
export const sparseXlsx = () =>
  xlsx([
    {
      name: "Far",
      data: `<row r="1"><c r="A1"><v>1</v></c></row><row r="1048576"><c r="XFD1048576" t="str"><v>the far corner</v></c></row>`
    }
  ])
