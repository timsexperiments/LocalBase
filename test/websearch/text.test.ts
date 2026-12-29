// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What is left of a web page as text: what a reader sees, and nothing that was hidden from them. */
import { describe, expect, test } from "bun:test"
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
    ["open tags", "<div>".repeat(400_000)],
    ["comments that don't end", "<!--".repeat(500_000)],
    ["scripts that don't end", "<script>".repeat(250_000)],
    ["quotes that don't end", '<a b="'.repeat(330_000)],
    ["cells", "<td></td>".repeat(220_000) + "x"],
    ["white space", " \n".repeat(1_000_000) + "x"],
    ["less-than signs", "<".repeat(2_000_000)],
    ["entities", "&#x".repeat(700_000)],
    ["styles", `<p${" style=".repeat(600)}>`.repeat(490)],
    ["one tag full of styles", "<p" + " style=".repeat(300_000) + ">"],
    ["one tag full of names", "<p" + " a".repeat(1_000_000) + " style>"]
  ])("of 2 MB of %s takes no more than a moment", (_, html) => {
    const began = performance.now()
    htmlText(html)
    expect(performance.now() - began).toBeLessThan(1000)
  })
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
