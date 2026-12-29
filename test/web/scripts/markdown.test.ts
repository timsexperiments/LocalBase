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

  describe("nested without end", () => {
    const text = (n: any): string =>
      Array.isArray(n)
        ? n.map(text).join("")
        : (n.v ?? n.text ?? text(n.c ?? n.items ?? [...(n.head ?? []), ...(n.rows ?? [])]))
    const depth = (n: any): number =>
      typeof n !== "object" ? 0 : 1 + Math.max(0, ...Object.values(n).map((child) => depth(child)))

    test.each<[string, string]>([
      ["quotes", ">".repeat(100_000)],
      ["quotes and lists", "> - ".repeat(5000) + "end"],
      ["bullets", "* + ".repeat(5000) + "end"],
      ["numbers", "1. ".repeat(5000) + "end"],
      ["indented lists", Array.from({ length: 500 }, (_, i) => `${"  ".repeat(i)}- end`).join("\n")],
      ["marks", "**a _b ~~c ".repeat(300) + "end" + "~~ _ **".repeat(300)],
      ["closed marks", "*_".repeat(2000) + "end" + "_*".repeat(2000)],
      ["marks in a table", `| a |\n|---|\n| ${"*_".repeat(2000)}end${"_*".repeat(2000)} |`],
      ["marks in a heading", `# ${"~~*".repeat(2000)}end${"*~~".repeat(2000)}`]
    ])("%s are cut off, and keep their words", (name, markdown) => {
      const start = performance.now()
      const blocks = parse(markdown)
      expect(performance.now() - start).toBeLessThan(1000)
      expect(depth(blocks)).toBeLessThan(250)
      if (name !== "quotes") expect(text(blocks)).toContain("end")
    })

    test("leaves what people write as it was", () => {
      const quoted = JSON.stringify(parse("> ".repeat(12) + "deep"))
      expect(quoted.match(/"t":"quote"/g)).toHaveLength(12)
      expect(quoted).not.toContain(">")
    })
  })

  test.each<[string, string]>([
    ["bold words", "**a** and "],
    ["marks that never close", "**a _b ~~c "],
    ["code", "`a` and "],
    ["runs of backticks", "`a``b```c "],
    ["links that never close", "[a]( "]
  ])("a long paragraph of %s takes time in step with its length", (_, words) => {
    const text = words.repeat(20_000)
    const start = performance.now()
    parse(text)
    expect(performance.now() - start).toBeLessThan(5000)
  })

  test.each([
    ["***a** b*", "<b>*a</b> b*"],
    ["**a *b* c** d", "<b>a <i>b</i> c</b> d"],
    ["snake_case_name and _a_", "snake_case_name and <i>a</i>"],
    ["``a`b`` `c", "<c>a`b</c> `c"],
    ["**open and **a**", "<b>open and **a</b>"],
    ["\\*a* ~~b~~ 2 * 3", "*a* <s>b</s> 2 * 3"]
  ])("%s has its marks in place", (markdown, shown) => {
    const tags: Record<string, string> = { strong: "b", em: "i", del: "s", code: "c" }
    const show = (n: any): string =>
      n.t === "text" ? n.v : `<${tags[n.t]}>${n.v ?? n.c.map(show).join("")}</${tags[n.t]}>`
    expect(parse(markdown)[0].c.map(show).join("")).toBe(shown)
  })

  test("parses hostile input quickly", () => {
    const markdown = ("*a " + "b ".repeat(2000) + "\n").repeat(50) + "_".repeat(5000)
    const start = performance.now()
    parse(markdown)
    expect(performance.now() - start).toBeLessThan(500)
  })
})
