// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Small PDFs, made here so that what each one holds can be read. */
import { createHash } from "node:crypto"
import { brotliCompressSync, constants, deflateSync } from "node:zlib"

const latin1 = (text: string) => Buffer.from(text, "latin1")
const hex = (bytes: Uint8Array) => `<${Buffer.from(bytes).toString("hex")}>`
const md5 = (...parts: ReadonlyArray<Uint8Array>) => {
  const hash = createHash("md5")
  for (const part of parts) hash.update(part)
  return hash.digest()
}

const rc4 = (key: Uint8Array, data: Uint8Array) => {
  const s = Uint8Array.from({ length: 256 }, (_, i) => i)
  const swap = (i: number, j: number) => ([s[i], s[j]] = [s[j]!, s[i]!])
  for (let i = 0, j = 0; i < 256; i++) swap(i, (j = (j + s[i]! + key[i % key.length]!) & 255))
  let i = 0
  let j = 0
  return data.map((byte) => {
    i = (i + 1) & 255
    swap(i, (j = (j + s[i]!) & 255))
    return byte ^ s[(s[i]! + s[j]!) & 255]!
  })
}

const PAD = Buffer.from("28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a", "hex")
const ID = Buffer.alloc(16, 7)

/** The standard security handler's first revision: weak, and enough to ask for a password. */
const lock = (password: string) => {
  const padded = Buffer.concat([latin1(password), PAD]).subarray(0, 32)
  const owner = rc4(md5(padded).subarray(0, 5), padded)
  const permissions = Buffer.from([0xfc, 0xff, 0xff, 0xff])
  const key = md5(padded, owner, permissions, ID).subarray(0, 5)
  return {
    dictionary: `<< /Filter /Standard /V 1 /R 2 /O ${hex(owner)} /U ${hex(rc4(key, PAD))} /P -4 >>`,
    seal: (object: number, data: Uint8Array) => {
      const salt = Buffer.from([object & 255, object >> 8, 0, 0, 0])
      return rc4(md5(key, salt).subarray(0, 10), data)
    }
  }
}

interface Page {
  /** What the page draws. */
  readonly content: string
  /** Each is written out, or refers to an object. */
  readonly annotations?: ReadonlyArray<string>
  /** Refers to the streams to draw, in place of content's. */
  readonly contents?: string
  readonly resources?: string
}

interface Options {
  readonly font?: ReadonlyArray<string>
  readonly compress?: boolean
  readonly password?: string
  readonly catalog?: string
  /** More objects. With one page and a font of one object, the first is object 6. */
  readonly more?: ReadonlyArray<string | Packed>
}

/** A stream as it is stored, with what its dictionary says of it. */
interface Packed {
  readonly dictionary: string
  readonly data: Uint8Array
}

const HELVETICA = ["<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"]

/** Puts a PDF together. `font` is the font's object, then those it refers to, the first of them as object 4. */
const pdf = (
  pages: ReadonlyArray<Page>,
  { font = HELVETICA, compress, password, catalog = "", more = [] }: Options = {}
) => {
  const lockedWith = password === undefined ? undefined : lock(password)
  const objects: Array<Buffer> = []
  const stream = (text: string) => {
    const data = compress ? deflateSync(latin1(text)) : latin1(text)
    const sealed = lockedWith?.seal(objects.length + 1, data) ?? data
    const start = `<< /Length ${sealed.length}${compress ? " /Filter /FlateDecode" : ""} >>\nstream\n`
    return Buffer.concat([latin1(start), sealed, latin1("\nendstream")])
  }
  const first = 3 + font.length
  const at = pages.map((_, i) => first + 2 * i)
  objects.push(latin1(`<< /Type /Catalog /Pages 2 0 R ${catalog} >>`))
  objects.push(latin1(`<< /Type /Pages /Count ${pages.length} /Kids [${at.map((n) => `${n} 0 R`).join(" ")}] >>`))
  for (const part of font) objects.push(part.startsWith("<<") ? latin1(part) : stream(part))
  for (const { content, annotations = [], contents, resources = "/Font << /F 3 0 R >>" } of pages) {
    const page = `/Parent 2 0 R /MediaBox [0 0 595 842] /Resources << ${resources} >>`
    objects.push(
      latin1(
        `<< /Type /Page ${page} /Contents ${contents ?? `${objects.length + 2} 0 R`} /Annots [${annotations.join(" ")}] >>`
      )
    )
    objects.push(stream(content))
  }
  for (const object of more) {
    if (typeof object === "string") objects.push(latin1(object))
    else {
      const start = `<< /Length ${object.data.length} ${object.dictionary} >>\nstream\n`
      objects.push(Buffer.concat([latin1(start), object.data, latin1("\nendstream")]))
    }
  }
  if (lockedWith) objects.push(latin1(lockedWith.dictionary))

  const chunks = [latin1("%PDF-1.7\n")]
  let length = chunks[0]!.length
  const offsets = objects.map((object, i) => {
    const chunk = Buffer.concat([latin1(`${i + 1} 0 obj\n`), object, latin1("\nendobj\n")])
    chunks.push(chunk)
    return (length += chunk.length) - chunk.length
  })
  const entries = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
  const encrypt = lockedWith ? `/Encrypt ${objects.length} 0 R /ID [${hex(ID)} ${hex(ID)}]` : ""
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${encrypt} >>\nstartxref\n${length}\n%%EOF\n`
  chunks.push(latin1(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}${trailer}`))
  return new Uint8Array(Buffer.concat(chunks))
}

const show = (strings: ReadonlyArray<string>) =>
  `BT /F 12 Tf 14 TL 50 780 Td ${strings.map((string) => `${string} Tj T*`).join(" ")} ET`
const literal = (line: string) => `(${line.replace(/[\\()]/g, "\\$&")})`

/** A PDF of pages of lines. A page of null holds a drawing and no text, as a scan does. */
export const textPdf = (pages: ReadonlyArray<string | null>, options?: Omit<Options, "font">) =>
  pdf(
    pages.map((text) => ({ content: text === null ? "20 20 500 700 re f" : show(text.split("\n").map(literal)) })),
    options
  )

/** Text in any script, in a font that says which character each of its codes stands for. */
export const unicodePdf = (text: string) => {
  const units = [...text].map((character) => Buffer.from(character, "utf16le").swap16().toString("hex"))
  const code = (i: number) => (i + 1).toString(16).padStart(4, "0")
  const chars = units.map((unit, i) => `<${code(i)}> <${unit}>`).join("\n")
  return pdf([{ content: show([`<${units.map((_, i) => code(i)).join("")}>`]) }], {
    compress: true,
    font: [
      "<< /Type /Font /Subtype /Type0 /BaseFont /Any /Encoding /Identity-H /DescendantFonts [4 0 R] /ToUnicode 5 0 R >>",
      "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Any /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 1000 >>",
      `/CIDInit /ProcSet findresource begin begincmap 1 begincodespacerange <0000> <ffff> endcodespacerange ${units.length} beginbfchar\n${chars}\nendbfchar endcmap end`
    ]
  })
}

/** "日本語の申告書" as Shift JIS codes with no word of what they stand for: it takes pdf.js's character maps. */
export const JAPANESE = "日本語の申告書"
export const shiftJisPdf = () =>
  pdf([{ content: show(["<93fa967b8cea82cc905c8d908f91>"]) }], {
    font: [
      "<< /Type /Font /Subtype /Type0 /BaseFont /Ryumin-Light-90ms-RKSJ-H /Encoding /90ms-RKSJ-H /DescendantFonts [4 0 R] >>",
      "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /Ryumin-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> /DW 1000 >>"
    ]
  })

/** A filled-in form that also tries to run a script and to reach another address when it is opened. */
export const busyFormPdf = (elsewhere: string) =>
  pdf(
    [
      {
        content: show([literal("Application form")]),
        annotations: [
          "<< /Type /Annot /Subtype /Widget /FT /Tx /T (surname) /TU (Family name) /V (Okonkwo) /Rect [50 600 250 620] >>",
          `<< /Type /Annot /Subtype /Link /Rect [0 0 595 842] /A << /S /URI /URI (${elsewhere}/link) >> >>`
        ]
      }
    ],
    {
      catalog: `/OpenAction << /S /JavaScript /JS (app.launchURL\\("${elsewhere}/script"\\); globalThis.pdfRan = true) >> /AA << /O << /S /URI /URI (${elsewhere}/open) >> >>`
    }
  )

/** One page with a text field, a ticked box, one that isn't and a button. */
export const tickedPdf = () =>
  pdf([
    {
      content: show([literal("Membership")]),
      annotations: [
        "<< /Type /Annot /Subtype /Widget /FT /Tx /T (notes) /V (First line\\rSecond line) /Rect [50 600 250 620] >>",
        "<< /Type /Annot /Subtype /Widget /FT /Btn /T (yes) /V /Yes /AS /Yes /Rect [50 500 60 510] >>",
        "<< /Type /Annot /Subtype /Widget /FT /Btn /T (no) /AS /Off /Rect [50 480 60 490] >>"
      ]
    }
  ])

/**
 * A page with the same text field so many times, each with the same value of a megabyte. pdf.js alone
 * makes a copy of the value for each: gigabytes, from a file of one.
 */
export const swollenFormPdf = (times: number) =>
  pdf([{ content: show([literal("A form")]), annotations: Array(times).fill("7 0 R") }], {
    more: [
      `(${"swollen ".repeat(1 << 17)})`,
      "<< /Type /Annot /Subtype /Widget /FT /Tx /T (a) /V 6 0 R /Rect [50 600 250 620] >>"
    ]
  })

/** One line of a megabyte of codes, each of which stands for 500 characters. */
export const swollenTextPdf = () => {
  const unit = `<${"0061".repeat(500)}>`
  // Small enough to stay on the page: pdf.js leaves out what is beside it.
  return pdf([{ content: `BT /F 0.0005 Tf 50 780 Td (${"x".repeat(1 << 20)}) Tj ET` }], {
    compress: true,
    font: [
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 4 0 R >>",
      `/CIDInit /ProcSet findresource begin begincmap 1 begincodespacerange <00> <ff> endcodespacerange 1 beginbfchar\n<78> ${unit}\nendbfchar endcmap end`
    ]
  })
}

const FLATE = "/Filter /FlateDecode"
const blank = (megabytes: number, byte = 32) => deflateSync(Buffer.alloc(megabytes << 20, byte))

/** Small files that would each become gigabytes, one way each. */
export const hostilePdfs = (): Readonly<Record<string, Uint8Array>> => {
  const content = show([literal("A form")])
  // A million empty strings. Joined, they are two megabytes of commas.
  const empties = `[${"()".repeat(1 << 20)}]`
  const uses = (times: number) => Array<string>(times).fill("7 0 R")
  // One map that gives each of 65,536 codes 500 characters. Each font would unpack it again.
  const map = `/CIDInit /ProcSet findresource begin begincmap 1 begincodespacerange <0000> <ffff> endcodespacerange 1 beginbfrange\n<0000> <ffff> <${"0061".repeat(500)}>\nendbfrange endcmap end`
  const fonts = Array.from({ length: 20 }, (_, i) => i)
  return {
    "form-4000.pdf": swollenFormPdf(4000),
    "text.pdf": swollenTextPdf(),
    "empties.pdf": pdf([{ content, annotations: uses(100) }], {
      more: [empties, "<< /Type /Annot /Subtype /Widget /FT /Ch /T (a) /V 6 0 R /Rect [50 600 250 620] >>"]
    }),
    "notes.pdf": pdf([{ content, annotations: uses(250) }], {
      more: [empties, "<< /Type /Annot /Subtype /FreeText /Contents 6 0 R /Rect [50 600 250 620] >>"]
    }),
    "fonts.pdf": pdf(
      [
        {
          content: `BT ${fonts.map((i) => `/G${i} 12 Tf () Tj`).join(" ")} ET`,
          resources: `/Font << ${fonts.map((i) => `/G${i} ${i + 8} 0 R`).join(" ")} >>`
        }
      ],
      {
        more: [
          { dictionary: FLATE, data: deflateSync(latin1(map)) },
          "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Any /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 1000 >>",
          ...fonts.map(
            (i) =>
              `<< /Type /Font /Subtype /Type0 /BaseFont /Any${i} /Encoding /Identity-H /DescendantFonts [7 0 R] /ToUnicode 6 0 R >>`
          )
        ]
      }
    ),
    "twice.pdf": pdf([{ content: "", contents: "6 0 R" }], {
      more: [{ dictionary: "/Filter [/FlateDecode /FlateDecode]", data: deflateSync(blank(300)) }]
    }),
    "brotli.pdf": pdf([{ content: "", contents: "6 0 R" }], {
      more: [
        {
          dictionary: "/Filter /BrotliDecode",
          data: brotliCompressSync(Buffer.alloc(300 << 20, 32), { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })
        }
      ]
    }),
    "repeated.pdf": pdf([{ content: "", contents: `[${"6 0 R ".repeat(100)}]` }], {
      more: [{ dictionary: FLATE, data: blank(32) }]
    })
  }
}

/** 200 pages that each unpack the same 2 MB, as a book does with its fonts. The worker counts 1.2 GB. */
export const bookPdf = () => {
  const count = 200
  const shared = 4 + 2 * count
  const pages = Array.from({ length: count }, (_, i) => ({
    content: show([literal(`Leaf ${i + 1}`)]),
    contents: `[${shared} 0 R ${5 + 2 * i} 0 R]`
  }))
  return pdf(pages, { more: [{ dictionary: FLATE, data: blank(2) }] })
}

/** A page with a picture of 300 MB, which only drawing it would unpack, and some text. */
export const picturePdf = () =>
  pdf(
    [
      {
        content: `/P Do ${show([literal("Beside the picture")])}`,
        resources: "/Font << /F 3 0 R >> /XObject << /P 6 0 R >>"
      }
    ],
    {
      more: [
        {
          dictionary: `/Type /XObject /Subtype /Image /Width 10240 /Height 10240 /ColorSpace /DeviceRGB /BitsPerComponent 8 ${FLATE}`,
          data: blank(300, 255)
        }
      ]
    }
  )

/** A page of text, a scan, and a scan with a stamp typed on it, packed the way fax machines and scanners do. */
export const scanPdf = () => {
  const resources = "/Font << /F 3 0 R >> /XObject << /P 10 0 R >>"
  const scan = "q 595 0 0 842 0 0 cm /P Do Q"
  // Each of the 16 rows is eight white dots, then eight black ones.
  const bits = "10011000101".repeat(16)
  const data = Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)))
  return pdf(
    [
      { content: show([literal("The minutes of the meeting.")]), resources },
      { content: scan, resources },
      { content: `${scan} ${show([literal("Received 4 May")])}`, resources }
    ],
    {
      more: [
        {
          dictionary:
            "/Type /XObject /Subtype /Image /Width 16 /Height 16 /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K 0 /Columns 16 /Rows 16 /EndOfBlock false >>",
          data
        }
      ]
    }
  )
}

/** Pictures of pages with some text of their own, by what is to become of them. The first page has no picture. */
export const picturesPdf = () => {
  const FULL = "q 595 0 0 842 0 0 cm"
  // Text that runs off the page isn't read.
  const outOfSight = (text: string) =>
    `BT 3 Tr /F 8 Tf 10 TL 20 700 Td ${text
      .match(/.{1,70}/g)!
      .map((line) => `(${line}) Tj T*`)
      .join(" ")} ET`
  const stamp = show([literal("Received 4 May")])
  const letter = "Typed on the scan of an older letter, which says something else. "
  const pages = {
    typed: [show([literal("No picture here.")])],
    read: [
      `${FULL} /Mask Do Q ${stamp}`,
      `${FULL} /Form Do Q ${stamp}`,
      `${FULL} BI /W 16 /H 16 /CS /G /BPC 8 ID ${"\x20".repeat(128)}${"\xe0".repeat(128)} EI Q ${stamp}`,
      `${FULL} /Mask Do Q ${outOfSight("7")}`
    ],
    toldOf: [
      `${FULL} /Huge Do Q ${stamp}`,
      `${FULL} /Damaged Do Q ${stamp}`,
      `${FULL} /Mask Do Q ${show([literal(letter), literal(letter), literal(letter), literal(letter)])}`
    ],
    allThere: [`${FULL} /Mask Do Q ${outOfSight(letter.repeat(4))}`, `q 60 0 0 60 20 20 cm /Mask Do Q ${stamp}`]
  }
  const contents = Object.values(pages).flat()
  const first = 4 + 2 * contents.length
  const names = ["Mask", "Form", "Huge", "Damaged"].map((name, i) => `/${name} ${first + i} 0 R`).join(" ")
  const resources = `/Font << /F 3 0 R >> /XObject << ${names} >>`
  const image = (size: number, more: string) => `/Type /XObject /Subtype /Image /Width ${size} /Height ${size} ${more}`
  const gray = "/ColorSpace /DeviceGray /BitsPerComponent"
  const fax = "/Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns 8000 /Rows 8000 >>"
  return pdf(
    contents.map((content) => ({ content, resources })),
    {
      more: [
        {
          dictionary: image(16, "/ImageMask true /BitsPerComponent 1"),
          data: Uint8Array.from({ length: 32 }, (_, i) => (i % 4 < 2 ? 0xf0 : 0x0f))
        },
        {
          dictionary: `/Type /XObject /Subtype /Form /BBox [0 0 1 1] /Resources << /XObject << /Mask ${first} 0 R >> >>`,
          data: latin1("/Mask Do")
        },
        { dictionary: image(8000, `${gray} 1 ${fax}`), data: Buffer.alloc(100, 0xff) },
        { dictionary: image(1000, `${gray} 8 /Filter /JPXDecode`), data: Buffer.alloc(100, 7) }
      ]
    }
  )
}

/** A line of 300,000 dots, too small to run off the page. */
export const dotsPdf = () =>
  pdf([{ content: `BT /F 0.001 Tf 50 700 Td (${".".repeat(300_000)}x) Tj ET` }], { compress: true })

/** A blank form that is described twice, as tax forms are: in ordinary fields, and in XFA. */
export const blankFormPdf = () =>
  pdf(
    [
      {
        content: show([literal("Blank form")]),
        annotations: ["6 0 R"]
      }
    ],
    {
      catalog: "/AcroForm << /Fields [6 0 R] /XFA [(datasets) 7 0 R] >>",
      more: [
        "<< /Type /Annot /Subtype /Widget /FT /Tx /T (surname) /Rect [50 600 250 620] >>",
        { dictionary: "", data: latin1("<xfa:datasets/>") }
      ]
    }
  )

/** A form with a value that may be missing: a field that doesn't say which field it is part of. */
export const unsurePdf = () =>
  pdf(
    [
      {
        content: show([literal("Application")]),
        annotations: ["<< /Type /Annot /Subtype /Widget /Rect [50 600 250 620] >>"]
      }
    ],
    { catalog: "/AcroForm << /Fields [<< /FT /Tx /T (surname) /V (Okonkwo) >>] >>" }
  )

export const damagedPdf = () => new TextEncoder().encode("%PDF-1.7\nnothing that follows is a PDF\n%%EOF\n")
