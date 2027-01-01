// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the page says in place of a picture that doesn't come. */
import { expect, test } from "bun:test"
import { MemoryStorage, script, useGlobals } from "./support.ts"

const use = useGlobals()

/** shell.js on a page with one picture that failed to load, whose address now answers like this. */
const openShell = async (answer: () => Promise<Response>, hasWords = true) => {
  const words = { textContent: "Couldn’t be loaded" }
  const gone = { hidden: true, querySelector: () => words }
  const img = {
    hidden: false,
    complete: true,
    naturalWidth: 0,
    src: "/x",
    parentElement: { querySelector: () => (hasWords ? gone : null) }
  }
  const settled: Array<(event: object) => void> = []
  const asked: Array<string> = []
  const nothing = () => {}
  const root = { style: { setProperty: nothing }, toggleAttribute: nothing, clientHeight: 0 }
  use({
    document: {
      documentElement: root,
      body: { dataset: {} },
      hidden: true,
      addEventListener: (name: string, run: (event: object) => void) => {
        if (name === "htmx:afterSettle") settled.push(run)
      },
      querySelector: () => null,
      querySelectorAll: (selector: string) => (selector === "img[data-result-img]" ? [img] : [])
    },
    window: {},
    location: { pathname: "/app/studio/image" },
    localStorage: new MemoryStorage(),
    sessionStorage: new MemoryStorage(),
    matchMedia: () => ({ matches: false }),
    addEventListener: nothing,
    ResizeObserver: class {},
    fetch: (address: string) => {
      asked.push(address)
      return answer()
    }
  })
  await script("shell", true)
  await Bun.sleep(0)
  return { img, gone, words, asked, settle: () => settled.forEach((run) => run({})) }
}

test.each<[string, () => Promise<Response>, string]>([
  ["is gone", async () => new Response("", { status: 404 }), "No longer available"],
  ["fails for a moment", async () => new Response("", { status: 503 }), "Couldn’t be loaded"],
  ["can't be reached", () => Promise.reject(new TypeError("offline")), "Couldn’t be loaded"]
])("a picture that %s says so, and is asked for only once more", async (_, answer, says) => {
  const { img, gone, words, asked, settle } = await openShell(answer)
  settle()
  await Bun.sleep(0)
  expect([img.hidden, gone.hidden, words.textContent, asked]).toEqual([true, false, says, ["/x"]])
})

test("a picture with no room for words is hidden, and not asked for again", async () => {
  const { img, asked } = await openShell(async () => new Response("", { status: 404 }), false)
  expect([img.hidden, asked]).toEqual([true, []])
})
