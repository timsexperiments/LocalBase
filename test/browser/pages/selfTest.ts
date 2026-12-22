// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Shows each page check something it must catch. A check that cannot fail proves nothing, and whether
 * these can depends on the browser, so they run with every matrix.
 */
import { addCss, overflow, PHONE_LAYOUT } from "./inPage.ts"
import { Ledger, type Page } from "./ledger.ts"
import { PageChecks } from "./matrix.ts"
import type { Tab } from "./tab.ts"

const LOGIN: Page = { name: "self-test", path: "/app/login", signedOut: true }

/** Adds html to the page and runs script with the element #planted as p. The page's CSP allows both. */
const plant = (html: string, script = "") => `(() => {
  document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(html)});
  const p = document.getElementById("planted");
  ${script}
})()`

interface Planted {
  readonly check: "keyboard" | "sheets" | "reducedMotion"
  readonly what: string
  readonly prepare: string
  /** What the findings must include: their kind and detail together. */
  readonly expected: ReadonlyArray<RegExp>
}

const PLANTED: ReadonlyArray<Planted> = [
  {
    check: "keyboard",
    what: "a control with no focus ring",
    prepare: `${addCss("#planted:focus{outline:none!important;box-shadow:none!important}")}; ${plant(`<button id="planted">No ring</button>`)}`,
    expected: [/focus-not-visible.*#planted/]
  },
  {
    check: "keyboard",
    what: "a control Tab skips",
    prepare: plant(
      `<button id="planted">Skipped</button><button id="after">After</button>`,
      `p.addEventListener("focus", () => document.getElementById("after").focus());`
    ),
    expected: [/not-reachable.*#planted/]
  },
  {
    check: "keyboard",
    what: "a keyboard trap",
    prepare: plant(
      `<button id="planted">Trap</button>`,
      `p.addEventListener("keydown", (e) => { if (e.key === "Tab") e.preventDefault(); });`
    ),
    expected: [/keyboard-trap.*#planted/]
  },
  {
    check: "keyboard",
    what: "a focused control off screen",
    prepare: plant(`<button id="planted">Away</button>`, `p.style.cssText = "position:fixed;left:-500px;top:0";`),
    expected: [/focus-off-screen.*#planted/]
  },
  {
    check: "keyboard",
    what: "a focused control under another element",
    prepare: plant(
      `<button id="planted">Under</button><div id="cover"></div>`,
      `p.style.cssText = "position:fixed;left:10px;top:10px"; document.getElementById("cover").style.cssText = "position:fixed;inset:0;z-index:99999";`
    ),
    expected: [/focus-covered.*#planted/]
  },
  {
    check: "sheets",
    what: "an opener that does nothing, beside something else expanded",
    prepare: plant(
      `<button id="planted" data-open-sheet="none">Dead</button><button aria-expanded="true">Other</button>`
    ),
    expected: [/sheet.*Enter did not open it/]
  },
  {
    check: "sheets",
    what: "a sheet that does not take focus, hold it or close",
    prepare: plant(
      `<button id="planted" data-open-sheet="loose">Loose</button><dialog id="sheet"><button>Inside</button></dialog>`,
      `p.addEventListener("click", () => { document.getElementById("sheet").show(); p.focus(); });`
    ),
    expected: [/focus is not inside the sheet/, /Tab leaves the open sheet/, /Escape did not close it/]
  },
  {
    check: "sheets",
    what: "a sheet that returns focus elsewhere",
    prepare: plant(
      `<button id="planted" data-open-sheet="elsewhere">Elsewhere</button><button id="other">Other</button><dialog id="sheet"><button>Inside</button></dialog>`,
      `p.addEventListener("click", () => { document.getElementById("other").focus(); document.getElementById("sheet").showModal(); });`
    ),
    expected: [/focus does not return to the opener/]
  },
  {
    check: "sheets",
    what: "a sheet with an image that has no alt text",
    prepare: plant(
      `<button id="planted" data-open-sheet="image">Image</button><dialog id="sheet"><button>Inside</button><img width="20" height="20" src="data:,"></dialog>`,
      `p.addEventListener("click", () => document.getElementById("sheet").showModal());`
    ),
    expected: [/axe:image-alt/]
  },
  {
    check: "reducedMotion",
    what: "an endless animation",
    prepare: `${addCss("@keyframes planted{to{transform:rotate(360deg)}}#planted{animation:planted 1s linear infinite;width:10px;height:10px}")}; ${plant(`<div id="planted"></div>`)}`,
    expected: [/reduced-motion.*planted/]
  }
]

const mustCatch = (what: string, caught: boolean, saw: unknown) => {
  if (!caught) throw new Error(`the checks missed ${what}; they saw ${JSON.stringify(saw)?.slice(0, 400)}`)
}

const provokeOverflow = async (tab: Tab) => {
  const addBlock = (css: string) => plant(`<div id="planted"></div>`, `p.style.cssText = ${JSON.stringify(css)};`)
  await tab.setScreen(390)
  await tab.open(LOGIN.path)
  await tab.evaluate(addBlock("width:1200px;height:4px"))
  await tab.until("the wide element to lay out", `document.scrollingElement.scrollWidth > 390`)
  const wide = await tab.evaluate(overflow(390))
  mustCatch("an element 1200 px wide", wide.over > 0, wide)

  // A classic scrollbar, as on Linux, takes room from the page on any platform once it is styled.
  await tab.setScreen(1280, { touch: false })
  await tab.open(LOGIN.path)
  await tab.evaluate(`${addCss("html::-webkit-scrollbar{width:15px}")}; ${addBlock("width:10px;height:4000px")}`)
  await tab.until("the scrollbar to take room", `document.documentElement.clientWidth < 1280`)
  const fits = await tab.evaluate(overflow(1280))
  mustCatch("that a page fits beside a scrollbar", fits.over <= 0, fits)
  await tab.evaluate(`document.getElementById("planted").style.width = document.documentElement.clientWidth + 5 + "px"`)
  await tab.until(
    "the width to lay out",
    `document.scrollingElement.scrollWidth > document.documentElement.clientWidth`
  )
  const beside = await tab.evaluate(overflow(1280))
  mustCatch("a page 5 px too wide beside a scrollbar", beside.over > 0, beside)
}

const provokePhoneLayout = async (tab: Tab) => {
  await tab.setScreen(390)
  await tab.open(LOGIN.path)
  await tab.evaluate(
    plant(
      `<button id="planted">x</button><div class="card" id="edge">Edge</div><div class="segmented" id="group"><a href="#" id="loose">Loose</a></div><div class="chip" id="cut">Much too long for its chip</div>`,
      `p.style.cssText = "width:20px;height:20px;padding:0;min-height:0;min-width:0";
       document.getElementById("edge").style.cssText = "position:absolute;left:0;top:0;width:100px";
       document.getElementById("group").style.cssText = "position:absolute;left:20px;top:200px;width:60px;height:50px";
       document.getElementById("loose").style.cssText = "position:absolute;left:70px;width:80px;height:44px";
       document.getElementById("cut").style.cssText = "width:30px;overflow:hidden;white-space:nowrap";`
    )
  )
  const problems: ReadonlyArray<string> = await tab.evaluate(PHONE_LAYOUT)
  for (const expected of [
    /under 44 px.*#planted/,
    /gutter.*#edge/,
    /outside its group.*#loose/,
    /text cut off.*#cut/
  ]) {
    mustCatch(
      String(expected),
      problems.some((problem) => expected.test(problem)),
      problems
    )
  }
}

/** Runs them all in tab and returns what each check was shown. Throws at the first thing missed. */
export const selfTest = async (tab: Tab, axe: string) => {
  tab.capturing = false
  await provokeOverflow(tab)
  await provokePhoneLayout(tab)

  tab.problems.length = 0
  await tab.evaluate(`setTimeout(() => { throw new Error("planted") }, 0); new Promise((r) => setTimeout(r, 20))`)
  mustCatch(
    "an exception",
    tab.problems.some((problem) => problem.includes("planted")),
    tab.problems
  )

  for (const { check, what, prepare, expected } of PLANTED) {
    const ledger = new Ledger()
    await tab.setScreen(1280, { reducedMotion: check === "reducedMotion", touch: false })
    await new PageChecks(tab, ledger, axe)[check](LOGIN, 1280, prepare)
    const said = ledger.findings.map(({ kind, detail }) => `${kind}: ${detail}`)
    for (const finding of expected)
      mustCatch(
        what,
        said.some((text) => finding.test(text)),
        said
      )
  }
  tab.capturing = true
  return [
    "an overflow",
    "a page too wide beside a scrollbar",
    "clipped, misplaced and small controls on a phone",
    "an exception",
    ...PLANTED.map(({ what }) => what)
  ]
}
