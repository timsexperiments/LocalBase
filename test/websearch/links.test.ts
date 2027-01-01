// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which links of a page are offered to a model, in which order, and under what words. */
import { expect, test } from "bun:test"
import { type Link, relatedLinks } from "../../src/websearch/links.ts"
import { htmlText } from "../../src/websearch/text.ts"

const LONG = "It says a good deal about the sea and those who live by it. ".repeat(30)
const page = (links: ReadonlyArray<Link>, more = {}) => ({
  url: "https://film.example/wiki/The_Ferry",
  title: "The Ferry",
  links,
  list: false,
  ...more
})
const link = (words: string, path = "/" + words.toLowerCase().replaceAll(" ", "-"), near = words): Link => ({
  url: path.startsWith("http") ? path : `https://film.example${path}`,
  words,
  near
})
const offered = (links: ReadonlyArray<Link>, about: string, more = {}) =>
  relatedLinks(page(links, more), about, 8).map(({ words }) => words)

test("what is asked about counts in a link's words and a short line around it, less in a long one, and the page's own subject little", () => {
  const links = [
    link("The Ferry in the press"),
    link("Jane Doe", "/wiki/Jane_Doe", "Directed by | Jane Doe"),
    link("Harbors of the north"),
    link("A town", "/town", `${LONG.slice(0, 90)} The director lived in a town.`),
    link("List of directors")
  ]
  expect(offered(links, "the ferry film Where was the director of The Ferry born?")).toEqual([
    "Jane Doe: Directed by | …",
    "List of directors",
    expect.stringMatching(/^A town: /),
    "The Ferry in the press"
  ])
})

test("the line around a link comes from the page, a name beside its value too", () => {
  const near = (html: string) => htmlText(`<p>${LONG}</p>${html}`).links.map((l) => l.near)
  expect(near(`<table><tr><th>Director</th><td><a href="/j">Jane</a></td></tr><tr><td>No</td></tr></table>`)).toEqual([
    "Director | Jane |"
  ])
  expect(near(`<dl><dt>Director</dt><dd><a href="/j">Jane</a></dd><dt>Music</dt></dl>`)).toEqual(["Director Jane"])
  expect(near(`<p>Before</p><p>By <a href="/j">Jane</a>, in 1999.</p><p>After</p>`)).toEqual(["By Jane, in 1999."])
})

test("a name beside a label comes before links that only share words with the question", () => {
  const html = `<table><tr><th>Architect</th><td><a href="/v">Jane Doe</a></td></tr></table>
    <p>${LONG} The <a href="/o">opera house</a> and its architects are in the same town, as is the school of the arts.</p>`
  const { links } = htmlText(html)
  const given = links.map(({ href, words, near }) => link(words, href, near))
  expect(offered(given, "theatre architect born When was the architect of the theatre born?")[0]).toBe(
    "Jane Doe: Architect | … |"
  )
})

test("a row of links says nothing of each, and a page's translations and versions aren't offered", () => {
  const row = ["English", "Dansk", "Deutsch"].map((w) => `<a href="/${w}">${w}</a>`).join(" ")
  expect(htmlText(`<p>${LONG}</p><div>${row} ferry</div>`).links.map((l) => l.near)).toEqual(["", "", ""])
  const cells = ["King", "tenor", "Jane"].map((w) => `<td><a href="/${w}">${w}</a></td>`).join("")
  const table = htmlText(`<p>${LONG}</p><table><tr>${cells}</tr></table>`).links
  expect(table.at(-1)!.near).toBe("King | tenor | Jane |")
  const url = "https://film.example/en/the-ferry"
  const links = [link("Ferry", "/da/the-ferry"), link("Ferry", "/16/the-ferry/"), link("Ferry crew", "/en/crew")]
  expect(offered(links, "ferry", { url })).toEqual(["Ferry crew"])
})

test("a link whose words say nothing is called by its line", () => {
  const links = [link("here", "/report", "The full report on the ferry accident is here."), link("»", "/b", "»")]
  expect(offered(links, "ferry accident report")).toEqual(["The full report on the ferry accident is here."])
})

test("menus, adverts, sign-in, sharing, files, other languages and pages given twice are left out", () => {
  const about = "ferry accident"
  const name = "Ferry accident"
  const out = [
    "https://x.example/intent/post?text=a",
    "https://www.social.example/sharer/sharer.php?u=a",
    "https://ad.doubleclick.net/a",
    "/index.php?title=Ferry&action=edit",
    "/wiki/Category:Ferries",
    "/report.pdf",
    "https://da.film.example/wiki/The_Ferry",
    "/",
    "/wiki/The_Ferry?utm_source=a"
  ].map((path) => link(name, path))
  const twice = [link(name, "/accident"), link(name, "https://www.film.example/accident/?utm_source=b")]
  expect(relatedLinks(page([...out, ...twice]), about, 8).map(({ url }) => url)).toEqual([
    "https://film.example/accident"
  ])
  const aside = [link("Sign in", "/login"), link("Privacy", "/privacy")]
  expect(offered(aside, about, { list: true })).toEqual([])
  expect(offered(aside, "What does its privacy policy say?")).toEqual(["Privacy"])
  expect(htmlText(`<p>${LONG}</p><a rel="sponsored" href="/buy">Ferry</a>`).links).toEqual([])
})

test("a page of text offers nothing that has nothing to do with the question, and a list all it has room for", () => {
  const links = Array.from({ length: 70 }, (_, i) => link(`Part ${i}`))
  links.push(link("Timeouts"))
  const about = "How do I set timeouts?"
  expect(offered(links.slice(0, 70), about)).toEqual([])
  expect(offered(links, "")).toEqual([])
  const list = relatedLinks(page(links, { list: true }), about, 8, 60)
  expect(list).toHaveLength(60)
  expect(list.slice(0, 2).map((l) => l.words)).toEqual(["Timeouts", "Part 0"])
})

test("words are matched from their start, numbers whole, and a link is one short line", () => {
  const links = [
    link("Trust"),
    link("Rust 2024 guide"),
    link("Release 120"),
    link("Version v12.4"),
    link("x ".repeat(60))
  ]
  expect(offered(links, "rust 12")).toEqual(["Rust 2024 guide", "Version v12.4"])
  const [long] = offered([link("ferry ".repeat(20).trim())], "ferry")
  expect(long!.length).toBeLessThanOrEqual(80)
})

test("only a page's own translations and versions are left out, not its neighbours", () => {
  const isOffered = (page: string, to: string) =>
    offered([link("Ferry", `https://film.example${to}`)], "ferry", { url: `https://film.example${page}`, title: "" })
      .length === 1
  const others = [
    ["/viewtopic.php?t=1", "/viewtopic.php?t=2"],
    ["/item?id=1", "/item?id=2"],
    ["/watch?v=1", "/watch?v=2"],
    ["/2023/results", "/2024/results"],
    ["/threading/reference", "/asyncio/reference"],
    ["/js/reference", "/go/reference"],
    ["/releases/v2.0", "/releases/v2.1"],
    ["/season/1/cast", "/season/2/cast"],
    ["/wiki/It", "/wiki/Is"]
  ] as const
  expect(others.filter(([page, to]) => !isOffered(page, to))).toEqual([])
  const same = [
    ["/en/the-ferry", "/da/the-ferry"],
    ["/the-ferry", "/en-GB/the-ferry"],
    ["/docs/16/the-ferry.html", "/docs/17/the-ferry.html"],
    ["/docs/v2.1/the-ferry", "/docs/latest/the-ferry"],
    ["/3/the-ferry", "/3.14/the-ferry"],
    ["/the-ferry?lang=en", "/the-ferry?lang=da"],
    ["/en/the-ferry", "/da/"]
  ] as const
  expect(same.filter(([page, to]) => isOffered(page, to))).toEqual([])
})

test("each part of an address is looked at once, however many it has", () => {
  const parts = 600
  const links = Array.from({ length: 20 }, (_, i) => link("Ferry", `${"/en".repeat(parts)}/p${i}`))
  const { test: was } = RegExp.prototype
  const { of } = Intl.DisplayNames.prototype
  let [tests, asked] = [0, 0]
  RegExp.prototype.test = function (s) {
    tests++
    return was.call(this, s)
  }
  Intl.DisplayNames.prototype.of = function (code) {
    asked++
    return of.call(this, code)
  }
  try {
    expect(offered(links, "ferry")).toHaveLength(8)
  } finally {
    RegExp.prototype.test = was
    Intl.DisplayNames.prototype.of = of
  }
  expect(asked).toBeLessThanOrEqual(1)
  expect(tests).toBeLessThan(links.length * (parts * 2 + 1000))
})

test("the site of what is asked about is found by its name, or by the line it is in", () => {
  const about = "ferry museum opening hours When does the Ferry Museum open?"
  const links = [
    link("Official website", "https://www.the-ferrymuseum.example/", "Website | Official website"),
    link("nfm.example", "https://nfm.example/", "The museum's own site is nfm.example"),
    link("Official website", "https://harbor.example/", "Website | Official website")
  ]
  expect(relatedLinks(page(links), about, 8).map(({ url }) => url)).toEqual([links[0]!.url, links[1]!.url])
  // In this site's own links its name says nothing.
  expect(offered([link("Shop")], "film times")).toEqual([])
})

test("a label has no number in brackets, as the list's own have", () => {
  const labels = offered(
    [
      link("[1] Ferry times [[2]3]"),
      link("【４】 Ferry crew"),
      link("here", "/here", "[5] The ferry is [6\u200b] here"),
      link("[7]", "/seven", "[7]")
    ],
    "ferry",
    { list: true }
  )
  expect(labels.toSorted()).toEqual(["Ferry crew", "Ferry times", "The ferry is here"])
})

test("a page that is mostly links is known by all of it, not by the start that is read", () => {
  const links = (n: number) => `<p><a href="/x">${"Ferry times ".repeat(5)}</a></p>`.repeat(n)
  expect(htmlText(`${`<p>${LONG}</p>`.repeat(50)}${links(200)}`).list).toBe(false)
  // Links past the first 500 count, and a page's own table of contents doesn't.
  expect(htmlText(`${`<p>${LONG}</p>`.repeat(25)}${links(1000)}`).list).toBe(true)
  expect(htmlText(links(100).replaceAll("/x", "#part")).list).toBe(false)
})

test("each number asked about is made into a pattern once, and only a link's first few lines are looked at", () => {
  const near = (line: string, at: number) => Array.from({ length: 40 }, (_, i) => (i === at ? line : "No")).join(" … ")
  const links = Array.from({ length: 50 }, (_, i) => link(`Part ${i}`, `/part-${i}`, near("Ferry", 9)))
  links.push(link("Jane", "/jane", near("Ferry", 3)))
  const Was = globalThis.RegExp
  let made = 0
  globalThis.RegExp = new Proxy(Was, {
    construct: (target, given: [string, string?]) => {
      made++
      return new target(...given)
    }
  })
  try {
    expect(offered(links, "ferry 1999 2001 2003")).toEqual(["Jane: No"])
  } finally {
    globalThis.RegExp = Was
  }
  expect(made).toBe(3)
})
