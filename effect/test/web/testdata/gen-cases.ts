// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Writes template-cases.json: the cases test/web/template.test.ts and gotemplate compare.
 *
 *	bun effect/test/web/testdata/gen-cases.ts > effect/test/web/testdata/template-cases.json
 */
type CaseFile = { name: string; text: string } | { repo: string }
interface Case {
  name: string
  files: Array<CaseFile>
  exec: string
  data: unknown
}

const one = (name: string, text: string, data: unknown): Case => ({
  name,
  files: [{ name: "t", text }],
  exec: "t",
  data
})

const nasty = `<a href="x">&'"+ =\`</a>`
const cases: Array<Case> = [
  one("text", "<p>{{.}}</p>", nasty),
  one("text html", "<p>{{.}}</p>", { $html: "<b>bold</b>" }),
  one("attr dq", `<p title="{{.}}">x</p>`, nasty),
  one("attr sq", `<p title='{{.}}'>x</p>`, nasty),
  one("attr unquoted", `<p title={{.}}>x</p>`, nasty),
  one("attr unquoted empty", `<p title={{.}}>x</p>`, ""),
  one("attr html", `<p title="{{.}}">x</p>`, { $html: '<b>a&amp;b</b> "c"' }),
  one("url js", `<a href="{{.}}">x</a>`, "javascript:alert(1)"),
  one("url path", `<a href="/app/models/m/{{.}}">x</a>`, "org/model name é?x=1#f"),
  one("url query", `<a href="/x?q={{.}}&r={{.}}">x</a>`, "a b&c=d/é"),
  one("url whole", `<a href="{{.}}">x</a>`, "https://example.com/a b?c=d e"),
  one("url typed", `<a href="{{.}}">x</a>`, { $url: "javascript:void(0)" }),
  one("url two", `<a href="{{.A}}{{.B}}">x</a>`, { A: "/a b", B: "c d?e f" }),
  one("url frag", `<a href="#{{.}}">x</a>`, "a b"),
  one("data url", `<div data-url="{{.}}" data-name="{{.}}"></div>`, "a b"),
  one("src", `<img src="{{.}}" alt="{{.}}">`, "/x.png?a=1&b=2"),
  one("action attr", `<form action="/app/x/{{.}}" method="post"></form>`, "a/b c"),
  one("srcset", `<img srcset="{{.}}">`, "/a.png 1x, /b c.png 2x"),
  one("script val", `<script>var x = {{.}};</script>`, nasty),
  one("script num", `<script>var x = {{.A}}, y = {{.B}};</script>`, { A: 3, B: [1, "two", true] }),
  one("script str", `<script>var x = "{{.}}";</script>`, nasty),
  one("script json", `<script type="application/json" id="m">{{.}}</script>`, { $js: '[{"id":"a<b"}]' }),
  one("script json string", `<script type="application/json">{{.}}</script>`, "plain"),
  one("script module src", `<script type="module" src="{{.}}"></script>`, "/app/js/a.js?v=1"),
  one("onclick", `<button onclick="go({{.}})">x</button>`, "a'b"),
  one("style", `<p style="color: {{.}}">x</p>`, "red"),
  one("style bad", `<p style="color: {{.}}">x</p>`, "expression(alert(1))"),
  one("textarea", `<textarea>{{.}}</textarea>`, nasty),
  one("title", `<title>{{.}}</title>`, nasty),
  one("attr name", `<input {{.}}>`, "checked"),
  one("attr name bad", `<input {{.}}>`, "onclick"),
  one("attr cond", `<input type="checkbox"{{if .}} checked{{end}} name="x">`, true),
  one("attr value cond", `<option value="{{.V}}"{{if .S}} selected{{end}}>{{.V}}</option>`, { V: 'a"b', S: true }),
  one("comments", "a<!-- c -->b{{/* x */}}c <!-- {{.}} --> d", "z"),
  one("stray lt", "a < b <3 and 1<2 <!DOCTYPE html>", null),
  one("doctype", "<!doctype html><p>x</p>", null),
  one("trim", "a  {{- . -}}  b\n {{- /* c */ -}} \n c", "X"),
  one("missing", `<p>{{.Nope}}</p><p title="{{.Nope}}">{{.A.B.C}}</p>`, {}),
  one("nil", `<p>{{.}}</p>`, null),
  one("numbers", `{{.I}} {{.F}} {{.Big}} {{.Neg}} {{.Small}}`, { I: 42, F: 1.5, Big: 1000000, Neg: -3, Small: 0.25 }),
  one("bools", `{{.T}} {{.F}} {{not .T}}`, { T: true, F: false }),
  one("range", `{{range .}}[{{.}}]{{else}}none{{end}}`, ["a", "b"]),
  one("range empty", `{{range .}}[{{.}}]{{else}}none{{end}}`, []),
  one("range nil", `{{range .X}}[{{.}}]{{else}}none{{end}}`, {}),
  one("range vars", `{{range $i, $e := .}}{{$i}}={{$e}};{{end}}`, ["a", "b", "c"]),
  one("range one var", `{{range $e := .}}{{$e}};{{end}}`, ["a", "b"]),
  one("range map", `{{range $k, $v := .}}{{$k}}={{$v}};{{end}}`, { b: 2, a: 1, c: 3 }),
  one("range int", `{{range 3}}{{.}}{{end}}`, null),
  one("range break", `{{range .}}{{if eq . "b"}}{{break}}{{end}}{{.}}{{end}}`, ["a", "b", "c"]),
  one("range continue", `{{range .}}{{if eq . "b"}}{{continue}}{{end}}{{.}}{{end}}`, ["a", "b", "c"]),
  one("dollar", `{{range .L}}{{$.N}}{{.}}{{end}}`, { L: ["x", "y"], N: "n" }),
  one("with", `{{with .A}}a={{.}}{{else}}none{{end}} {{with .B}}b={{.}}{{else with .C}}c={{.}}{{end}}`, {
    A: "1",
    C: "3"
  }),
  one("if chain", `{{if .A}}a{{else if .B}}b{{else if .C}}c{{else}}d{{end}}`, { C: 1 }),
  one("vars", `{{$x := .A}}{{$x}}{{$x = "two"}}{{$x}}{{if true}}{{$x = "three"}}{{end}}{{$x}}`, { A: "one" }),
  one("printf", `{{printf "%s-%d-%.1f-%q-%v" .S .I .F .S .I}} {{printf "%.12s" .L}} {{printf "%5.1f|%-4s|" .F .S}}`, {
    S: 'a"b',
    I: 7,
    F: 2.25,
    L: "abcdefghijklmnopqrstuvwxyz"
  }),
  one("print", `{{print "a" 1 2 "b" true}} {{print 1 2}}`, null),
  one("len index slice", `{{len .S}} {{len .L}} {{index .L 1}} {{index .M "k"}} {{slice .S 1 3}} {{len .M}}`, {
    S: "héllo",
    L: ["a", "b"],
    M: { k: "v" }
  }),
  one(
    "compare",
    `{{eq .A "x"}} {{eq .A "y" "x"}} {{ne .A "x"}} {{lt .N 3}} {{le .N 2}} {{gt .N 1}} {{ge .N 3}} {{lt "a" "b"}}`,
    {
      A: "x",
      N: 2
    }
  ),
  one("and or", `{{and .A .B}}|{{or .A .B}}|{{and .B .A}}|{{or .Z .B}}|{{if and .A (not .Z)}}y{{end}}`, {
    A: "a",
    B: "b",
    Z: ""
  }),
  one("pipe", `{{.A | printf "%s!"}} {{"x" | printf "%s-%s" "y"}} {{(.A) | len}}`, { A: "abc" }),
  one("chain", `{{(index .L 0).Name}}`, { L: [{ Name: "first" }] }),
  one("html func", `{{html .}} {{urlquery .}} {{. | urlquery}}`, "a b&<c>"),
  one("js func", `<p>{{js .}}</p>`, "a'b\"<c>"),
  {
    name: "template contexts",
    files: [
      {
        name: "t",
        text: `{{define "x"}}<b>{{.}}</b>{{end}}{{define "v"}}{{.}}{{end}}{{template "x" .}}<p title="{{template "v" .}}"></p><a href="/{{template "v" .}}">l</a>`
      }
    ],
    exec: "t",
    data: nasty
  },
  {
    name: "block override",
    files: [
      {
        name: "layout.html",
        text: `{{define "layout"}}<title>{{block "title" .}}Default{{end}}</title><main>{{block "main" .}}{{end}}</main>{{end}}`
      },
      { name: "page.html", text: `{{define "title"}}Page {{.}}{{end}}{{define "main"}}<p>{{.}}</p>{{end}}` }
    ],
    exec: "layout",
    data: "<x>"
  },
  {
    name: "empty define keeps",
    files: [
      { name: "a.html", text: `{{define "t"}}full{{end}}{{define "u"}}{{template "t"}}{{end}}` },
      { name: "b.html", text: `{{define "t"}}  {{end}}` }
    ],
    exec: "u",
    data: null
  },
  one("hx attr json", `<div hx-vals='{"id": "{{.}}"}' hx-headers='{"X-CSRF-Token": "{{.}}"}'></div>`, `a"b'c`),
  one("meta content", `<meta name="x" content="{{.}}">`, "a b; c=d"),
  one("unicode", `<p title="{{.}}">{{.}}</p>`, "héllo — ‘quotes’   ﷐"),
  one("svg", `<svg viewBox="0 0 {{.W}} {{.H}}"><rect x="{{.X}}" width="{{.W}}"/></svg>`, { W: 480, H: 20, X: 3 }),
  one("label for", `<label for="{{.}}">x</label><input id="{{.}}" name="{{.}}" value="{{.}}">`, "a b"),
  one("aria", `<div aria-label="{{.}}" role="{{.}}" class="a {{.}} b"></div>`, "x<y"),
  one("form controls", `<input type="number" min="{{.}}" max="{{.}}" step="{{.}}"><option value="{{.}}">`, 3),
  one(
    "hx-get",
    `<div hx-get="/app/x?id={{.}}" hx-post="/app/y/{{.}}" hx-target="#{{.}}" hx-trigger="load"></div>`,
    "a b/c"
  ),
  one("formaction", `<button formaction="/app/x/{{.}}">x</button>`, "a b"),
  one("poster", `<video poster="{{.}}" src="/v/{{.}}"></video>`, "x y"),
  one("download", `<a download="{{.}}" href="/a?f={{.}}">x</a>`, "a b.txt")
]

const pages = [
  "library",
  "running",
  "get",
  "details",
  "forbidden",
  "import",
  "backends",
  "lab",
  "studio",
  "voices",
  "chat",
  "settings",
  "admin",
  "welcome",
  "notfound",
  "noaccess",
  "connect",
  "usage"
]
for (const page of pages) {
  cases.push({
    name: `page ${page}`,
    files: [{ repo: "layout.html" }, { repo: "parts.html" }, { repo: `${page}.html` }],
    exec: "layout",
    data: { Page: page, CSRF: 'tok"en', LogoutURL: "", NoAuth: false }
  })
}
cases.push({
  name: "page localsignin",
  files: [{ repo: "localsignin.html" }],
  exec: "localsignin.html",
  data: { Title: "T<", Script: { $js: "1<2" } }
})

console.log(JSON.stringify(cases, null, 1))
export {}
