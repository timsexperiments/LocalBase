// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { script } from "./support.ts"

const { parse } = await script("markdown")

const reply =
  "Intro:\n\n- one\n- two\n\n```js\nx()\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nSee `code` and [link](https://example.com)."

describe("a reply", () => {
  test("parses into its blocks and inline parts", () => {
    const blocks = parse(reply)
    expect(blocks.map((b: any) => b.t)).toEqual(["p", "list", "code", "table", "p"])
    expect(blocks[1].items).toHaveLength(2)
    expect(blocks[4].c.map((n: any) => n.t)).toEqual(["text", "code", "text", "link", "text"])
  })

  test.each(["[x](javascript:alert(1))", "[x](data:text/html,hi)", "[x](JAVASCRIPT:alert(1))", "[x](//evil.example)"])(
    "%s is not a link",
    (markdown) => {
      expect(JSON.stringify(parse(markdown))).not.toContain('"t":"link"')
    }
  )

  test("keeps raw HTML as text", () => {
    const html = "<img src=x onerror=alert(1)> <script>alert(1)</script>"
    expect(parse(html)).toEqual([{ t: "p", c: [{ t: "text", v: html }] }])
  })

  test("still streaming, shows an unterminated fence as code", () => {
    expect(parse("Intro\n\n```py\nprint(1)")).toEqual([
      { t: "p", c: [{ t: "text", v: "Intro" }] },
      { t: "code", lang: "py", text: "print(1)" }
    ])
  })

  test("parses hostile input quickly", () => {
    const markdown = ("*a " + "b ".repeat(2000) + "\n").repeat(50) + "_".repeat(5000)
    const start = performance.now()
    parse(markdown)
    expect(performance.now() - start).toBeLessThan(500)
  })
})
