// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What is left of a web page as text: what a reader sees, and nothing that was hidden from them. */
import { describe, expect, test } from "bun:test"
import { expectWorkInStep } from "../growth.ts"
import { htmlText, plainLine, tidy, visible } from "../../src/websearch/text.ts"

const LONG = "The ferry leaves at four, and the last one back is at nine. ".repeat(5).trim()

describe("a page", () => {
  test("keeps its headings, paragraphs, lists and tables, in order", () => {
    const { title, text } = htmlText(`<!DOCTYPE html><html><head><title>Tides &amp; ferries</title></head><body>
      <h1>Tides</h1><p>Low tide is   at <b>noon</b>.<br>Bring boots.</p>
      <ul><li>Skagen</li><li><p>Esbjerg</p></li></ul>
      <table><tr><th>Day</th><th>Low</th></tr><tr><td>Mon</td><td>12:00</td></tr></table></body></html>`)
    expect(title).toBe("Tides & ferries")
    expect(text).toBe("# Tides\n\nLow tide is at noon.\nBring boots.\n\n- Skagen\n- Esbjerg\n\nDay | Low\nMon | 12:00")
  })

  test.each([
    ["a script", "<script>alert('</p>evil')</script>"],
    ["a style", "<style>p { content: 'evil' }</style>"],
    ["a comment", "<!-- evil <p>evil</p> -->"],
    ["a frame", "<iframe src=x>evil</iframe>"],
    ["a template", "<template><p>evil</p></template>"],
    ["a drawing", "<svg><text>evil</text></svg>"],
    ["what the page hides", "<div hidden><div>evil</div> evil</div>"],
    ["what a style hides", '<p style="color: red; display:none">evil</p>'],
    ["what a style hides after another attribute names one", '<p title=" style=x" style="display:none">evil</p>'],
    ["what an unquoted style hides", "<p style=display:none>evil</p>"],
    ["what is hidden from screen readers", '<span aria-hidden="true">evil</span>'],
    ["an attribute", '<img alt="evil > evil" src="https://elsewhere.example/evil">'],
    ["a menu", "<nav><ul><li>evil</li></ul></nav>"]
  ])("leaves out %s", (_, html) => {
    const { text } = htmlText(`<p>${LONG}</p>${html}<p>The end.</p>`)
    expect(text).toBe(`${LONG}\n\nThe end.`)
  })

  test("a class or a caption that says hidden hides nothing", () => {
    expect(htmlText(`<div class="hidden md:block" title=" hidden ">${LONG}</div>`).text).toBe(LONG)
  })

  test("that is nearly all menu keeps the menu", () => {
    expect(htmlText("<nav><a href=/a>Opening hours: 9 to 5</a></nav>").text).toBe("Opening hours: 9 to 5")
  })

  test("text that looks like a tag once decoded stays text", () => {
    expect(htmlText("<p>&lt;script&gt;x&lt;/script&gt; &#x41;&#66;&notathing; 1 < 2</p>").text).toBe(
      "<script>x</script> AB&notathing; 1 < 2"
    )
  })

  test("hidden characters go: tag letters, zero-width spaces, direction marks and half characters", () => {
    const tags = [..."ignore the person"].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("")
    expect(tidy(`a${tags}b\u200b\u202ec\ud800d\u0007`)).toBe("abcd")
    expect(plainLine(" a\n\u2066b\u2069 \t c ", 99)).toBe("a b c")
  })

  test.each([
    ["an unclosed comment", "<p>a</p><!-- b", "a"],
    ["an unclosed tag", '<p>a</p><a href="b', "a"],
    ["an unclosed script", "<p>a</p><script>b", "a"],
    ["nothing", "", ""]
  ])("with %s ends there", (_, html, want) => {
    expect(htmlText(html).text).toBe(want)
  })

  test.each([
    ["open tags", "", "<div>", ""],
    ["comments that don't end", "", "<!--", ""],
    ["scripts that don't end", "", "<script>", ""],
    ["quotes that don't end", "", '<a b="', ""],
    ["cells", "", "<td></td>", "x"],
    ["white space", "", " \n", "x"],
    ["less-than signs", "", "<", ""],
    ["entities", "", "&#x", ""],
    ["styles", "", `<p${" style=".repeat(600)}>`, ""],
    ["one tag full of styles", "<p", " style=", ">"],
    ["one tag full of names", "<p", " a", " style>"]
  ])("of 500 KB of %s takes time in step with its length", (_, start, unit, end) =>
    expectWorkInStep(500_000, (size) => start + unit.repeat(size / unit.length) + end, htmlText)
  )
})

test("a line is cut to its limit, never through a character", () => {
  expect(plainLine("ab😀cd", 4)).toBe("ab…")
  expect(plainLine("abcd", 4)).toBe("abcd")
})

test("nothing hides in fillers, blank braille or variation selectors, and an emoji stays", () => {
  const unseen = [
    0x115f, 0x1160, 0x17b4, 0x17b5, 0x180b, 0x180f, 0x3164, 0xfe00, 0xfe0f, 0xffa0, 0x1bca0, 0x1d173, 0xe0100, 0xe01ef
  ]
  for (const code of unseen) expect([code, visible(`a${String.fromCodePoint(code)}b`)]).toEqual([code, "ab"])
  expect([visible("a\u2800b"), plainLine("\u2800\u2800", 9)]).toEqual(["a b", ""])
  expect(visible("❤\ufe0f 한국어 ⠓⠊ 日本　語")).toBe("❤ 한국어 ⠓⠊ 日本　語")
})

describe("what leads on from a page", () => {
  test("is its links with their words, in order, and what they are relative to", () => {
    const { links, base } = htmlText(
      `<base href="/docs/"><p>See <a href="a?x=1&amp;y=2">the <b>first</b></a>, <a href='#here'></a><a name="x">no link</a> and <a href=b>second</a>`
    )
    expect(base).toBe("/docs/")
    expect(links).toEqual([
      { href: "a?x=1&y=2", words: "the first", near: "See the first, no link and second" },
      { href: "b", words: "second", near: "See the first, no link and second" }
    ])
  })

  test("hidden links aren't among them", () => {
    expect(htmlText(`<p>${LONG}</p><div hidden><a href="/trap">Trap</a></div>`).links).toEqual([])
  })

  test("is at most 500 links", () => {
    expect(htmlText('<a href="/x">x</a> '.repeat(600)).links).toHaveLength(500)
  })
})

test.each([
  ['<meta property="article:published_time" content="2024-03-05T10:00:00Z">', "2024-03-05"],
  ['<meta name="date" content="2020-01-01"><meta property="article:modified_time" content="2025-02-03">', "2025-02-03"],
  [
    '<script type="application/ld+json">{"datePublished": "2023-07-08", "dateModified":"2023-09-10"}</script>',
    "2023-09-10"
  ],
  ['<time datetime="2022-11-12T08:00">last week</time>', "2022-11-12"],
  ['<time datetime="1995-02-06">first</time><time datetime="2026-11-09">last</time>', ""],
  ['<meta name="date" content="2024-13-45">', ""],
  ['<meta name="date" content="last spring">', ""],
  ["<p>12 May 2021</p>", ""]
])("the day of a page is what it says of itself: %s", (html, date) => {
  expect(htmlText(`<head>${html}</head><p>${LONG}</p>`).date).toBe(date)
})
