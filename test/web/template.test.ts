// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { PAGES } from "../../src/web/core.ts"
import { TEMPLATE_FILES } from "../../src/web/assets.ts"
import { parse } from "../../src/web/template/parse.ts"
import { Templates, TrustedScript } from "../../src/web/template/templates.ts"

const set = (text: string) => new Templates([{ name: "t", text }])
const render = (text: string, data: unknown): string => Result.getOrThrow(set(text).render("t", data))

/** Every character that means something in markup. */
const HOSTILE = `<a href="x">&'"+`
const ESCAPED = "&lt;a href=&#34;x&#34;&gt;&amp;&#39;&#34;&#43;"

describe("escaping by context", () => {
  test.each<[string, string, unknown, string]>([
    ["text", "<p>{{.}}</p>", HOSTILE, `<p>${ESCAPED}</p>`],
    ["a double-quoted attribute", `<p title="{{.}}">x</p>`, HOSTILE, `<p title="${ESCAPED}">x</p>`],
    ["a single-quoted attribute", `<p title='{{.}}'>x</p>`, HOSTILE, `<p title='${ESCAPED}'>x</p>`],
    ["a textarea", "<textarea>{{.}}</textarea>", "</textarea><b>", "<textarea>&lt;/textarea&gt;&lt;b&gt;</textarea>"],
    ["a title", "<title>{{.}}</title>", "</title><b>", "<title>&lt;/title&gt;&lt;b&gt;</title>"],
    ["a script: URL", `<a href="{{.}}">x</a>`, "javascript:alert(1)", `<a href="#blocked-url">x</a>`],
    ["a data: URL", `<img src="{{.}}">`, "data:text/html,x", `<img src="#blocked-url">`],
    [
      "a whole URL",
      `<a href="{{.}}">x</a>`,
      "https://example.com/a b?c=d e",
      `<a href="https://example.com/a%20b?c=d%20e">x</a>`
    ],
    ["a URL's path", `<a href="/m/{{.}}">x</a>`, "org/a b é?x=1#f", `<a href="/m/org/a%20b%20%c3%a9?x=1#f">x</a>`],
    ["a URL's query", `<a href="/x?q={{.}}">x</a>`, "a b&c=d/é", `<a href="/x?q=a%20b%26c%3dd%2f%c3%a9">x</a>`],
    ["a URL's fragment", `<a href="#{{.}}">x</a>`, "a b", `<a href="#a%20b">x</a>`],
    [
      "other URL attributes",
      `<form action="/a/{{.}}"><button formaction="{{.}}" data-url="{{.}}"><video poster="{{.}}">`,
      "x y",
      `<form action="/a/x%20y"><button formaction="x%20y" data-url="x%20y"><video poster="x%20y">`
    ],
    [
      "htmx attributes that are not URL-escaped",
      `<div hx-get="/x?id={{.}}" hx-vals='{"id": "{{.}}"}'></div>`,
      `a"b`,
      `<div hx-get="/x?id=a&#34;b" hx-vals='{"id": "a&#34;b"}'></div>`
    ],
    [
      "a JSON script block",
      `<script type="application/json">{{.}}</script>`,
      [{ name: "</script><!-- & \u2028" }],
      `<script type="application/json">[{"name":"\\u003c/script\\u003e\\u003c!-- \\u0026 \\u2028"}]</script>`
    ],
    [
      "a trusted script",
      "<script>{{.}}</script>",
      new TrustedScript("if (a < b) {}"),
      "<script>if (a < b) {}</script>"
    ],
    ["an untrusted script value", "<script>{{.}}</script>", "alert(1)", `<script>"alert(1)"</script>`],
    [
      "one template in several contexts",
      `{{define "v"}}{{.}}{{end}}<p title="{{template "v" .}}">{{template "v" .}}</p><a href="/{{template "v" .}}">`,
      `a "b`,
      `<p title="a &#34;b">a &#34;b</p><a href="/a%20%22b">`
    ]
  ])("%s", (_, text, data, want) => {
    expect(render(text, data)).toBe(want)
  })
})

describe("contexts no value may reach", () => {
  test.each([
    "<p title={{.}}>",
    "<input {{.}}>",
    "<{{.}}>",
    "<a{{.}}>",
    "a <{{.}}",
    `<button onclick="go({{.}})">`,
    `<p style="color: {{.}}">`,
    "<style>a { color: {{.}} }</style>",
    `<img srcset="{{.}}">`,
    `<iframe srcdoc="{{.}}">`,
    `<div hx-on:click="{{.}}">`,
    "<script>var x = {{.}};</script>",
    `<script>var x = "{{.}}";</script>`,
    "<!-- {{.}} -->",
    `<a href="{{if .}}/a?{{end}}{{.}}">`,
    `{{if .}}<p title="{{end}}">`,
    `<p title="{{.}}`,
    `{{define "x"}}{{template "x"}}{{end}}{{template "x"}}`
  ])("%s", (text) => {
    expect(Result.isFailure(set(text).render("t", "x"))).toBe(true)
  })
})

describe("the language", () => {
  test.each<[string, string, unknown, string]>([
    ["missing fields print nothing", `<p title="{{.No}}">{{.A.B}}</p>`, {}, `<p title=""></p>`],
    ["if chains", "{{if .A}}a{{else if .B}}b{{else}}c{{end}}", { B: 1 }, "b"],
    ["an empty list is false", "{{if .}}some{{else}}none{{end}}", [], "none"],
    ["with", "{{with .A}}{{.}}{{else}}none{{end}}", { A: "a" }, "a"],
    [
      "range with an index, and the root",
      "{{range $i, $e := .L}}{{$i}}{{$e}}{{$.N}};{{end}}",
      { L: ["a"], N: 1 },
      "0a1;"
    ],
    ["range over nothing", "{{range .X}}x{{else}}none{{end}}", {}, "none"],
    ["assignment reaches the outer variable", `{{$x := "a"}}{{if true}}{{$x = "b"}}{{end}}{{$x}}`, null, "b"],
    [
      "logic and comparison",
      `{{or .Z .A}} {{and .A .Z}}{{eq .A "b" "a"}} {{ne .A "a"}} {{ge 2 2}}`,
      { A: "a", Z: "" },
      "a true false true"
    ],
    [
      "functions on lists and text",
      `{{len .L}}{{index .L 1}}{{slice "hello" 1 3}} {{printf "%.2s %.1f" "abc" 2}}`,
      { L: ["a", "b"] },
      "2bel ab 2.0"
    ],
    ["methods", `{{if .Can "x"}}yes{{end}}`, { Can: (p: string) => p === "x" }, "yes"],
    ["a later file's define replaces a block", `{{block "b" .}}old{{end}}{{define "b"}}new{{end}}`, null, "new"],
    ["comments leave no trace", "a{{/* b */}}c", null, "ac"]
  ])("%s", (_, text, data, want) => {
    expect(render(text, data)).toBe(want)
  })

  test("a failure while running gives none of the output", () => {
    expect(Result.isFailure(set("<p>part</p>{{index . 5}}").render("t", []))).toBe(true)
  })
})

describe("the app's templates", () => {
  const files = (names: ReadonlyArray<string>) => names.map((name) => ({ name, text: TEMPLATE_FILES[name] ?? "" }))

  test.each([...PAGES.map((page) => ["layout.html", "parts.html", `${page}.html`]), ["localsignin.html"]])(
    "%s %s %s: every template escapes",
    (...names) => {
      const sources = files(names.filter((name) => typeof name === "string"))
      const templates = new Templates(sources)
      for (const source of sources) {
        for (const name of parse(source.name, source.text).keys()) {
          // A fragment htmx swaps, or the page itself; the rest are only ever called from these.
          const checked = templates.check(name)
          expect([name, Result.isFailure(checked) ? checked.failure.message : ""]).toEqual([name, ""])
        }
      }
    }
  )
})
