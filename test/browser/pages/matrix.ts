// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Every page at each width and theme: overflow, accessibility, keyboard use, sheets and motion. */
import type { Json } from "../cdp.ts"
import {
  addCss,
  COUNT_OPENERS,
  FINITE_ANIMATIONS_END,
  FOCUSED,
  type Focused,
  focusOpener,
  MARK_TAB_STOPS,
  namesOfStops,
  overflow,
  PHONE_LAYOUT,
  RUNNING_ANIMATIONS
} from "./inPage.ts"
import { isPhone, isWalked, type Ledger, type Matrix, type Page } from "./ledger.ts"
import type { Tab } from "./tab.ts"

export interface Violation {
  readonly id: string
  readonly impact: string
  readonly help: string
  readonly nodes: number
  readonly targets: ReadonlyArray<string>
}

/** Checks one tab's pages and records what it did and found in a ledger. */
export class PageChecks {
  constructor(
    readonly tab: Tab,
    readonly ledger: Ledger,
    private readonly axe: string
  ) {}

  /** The WCAG A and AA violations on the page once it has finished moving: a fade changes contrast. */
  async violations(): Promise<ReadonlyArray<Violation>> {
    await this.tab.evaluate(FINITE_ANIMATIONS_END)
    await this.tab.evaluate(`if (!window.axe) { ${this.axe}; true }`)
    return this.tab
      .evaluate(`axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] }, resultTypes: ["violations"] })
      .then((r) => r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length, targets: v.nodes.slice(0, 3).map((n) => n.target.join(" ")) })))`)
  }

  /** Records the violations on the page as it is, under the name of its state. */
  async noteViolations(page: string, width: number, theme?: string) {
    const violations = await this.violations()
    if (violations.length === 0) return
    const capture = await this.tab.capture(`axe-${page}-${width}-${theme ?? ""}`)
    for (const { id, impact, help, nodes, targets } of violations) {
      this.ledger.findings.push({
        kind: `axe:${id}`,
        page,
        width,
        ...(theme === undefined ? {} : { theme }),
        detail: `${impact}: ${help} (${nodes} nodes): ${targets.join(", ")}`,
        capture
      })
    }
  }

  async cell({ name, path, signedOut }: Page, width: number, theme: string) {
    const { tab, ledger } = this
    const note = async (kind: string, detail: string) =>
      void ledger.findings.push({
        kind,
        page: name,
        width,
        theme,
        detail,
        capture: await tab.capture(`${kind}-${name}-${width}-${theme}`)
      })
    await tab.setScreen(width, { theme })
    tab.problems.length = 0
    await tab.open(path)
    // A redirect to sign-in would pass every check on the wrong page.
    if (!signedOut && (await tab.evaluate(`location.pathname.startsWith("/app/login")`))) {
      throw new Error(`${path} sent a signed-in browser to sign-in`)
    }
    if (isSamePage(path, await tab.evaluate(`location.pathname + location.search`))) {
      ledger.did("landed", name, width, theme)
    }

    const { over, room, wide } = await tab.evaluate(overflow(width))
    ledger.did("overflow", name, width, theme)
    if (over > 0) await note("overflow", `${over} px wider than the ${room} px there is: ${wide.join("; ")}`)

    await this.noteViolations(name, width, theme)
    ledger.did("axe", name, width, theme)

    for (const problem of tab.problems.filter((p) => /^(HTTP 5|exception)/.test(p))) await note("page-error", problem)
    ledger.did("page errors", name, width, theme)
  }

  async phoneLayout({ name }: Page, width: number) {
    const problems: ReadonlyArray<string> = await this.tab.evaluate(PHONE_LAYOUT)
    this.ledger.did("phone layout", name, width)
    if (problems.length === 0) return
    const capture = await this.tab.capture(`phone-${name}-${width}`)
    for (const detail of problems.slice(0, 8)) {
      this.ledger.findings.push({ kind: "phone-layout", page: name, width, detail, capture })
    }
  }

  /** Tab reaches every control; each is on screen, uncovered and shows focus; none holds focus. */
  async keyboard({ name, path }: Page, width: number, prepare = "") {
    const { tab, ledger } = this
    await tab.open(path)
    // Read where a control ends up, not where a transition or a smooth scroll has got to.
    await tab.evaluate(
      addCss("*,*::before,*::after{transition:none!important;animation:none!important;scroll-behavior:auto!important}")
    )
    await tab.evaluate(prepare)
    const expected: ReadonlyArray<string> = await tab.evaluate(MARK_TAB_STOPS)
    const noted = new Set<string>()
    const note = async (kind: string, detail: string) => {
      if (noted.has(detail) || noted.size >= 8) return
      noted.add(detail)
      const capture = await tab.capture(`keyboard-${name}-${width}-${noted.size}`)
      ledger.findings.push({ kind, page: name, width, detail, capture })
    }

    const reached = new Set<string>()
    let first = ""
    let previous = ""
    let repeats = 0
    let timesOffTheEnd = 0
    const mostPresses = Math.min(expected.length * 3 + 16, 150)
    for (let presses = 0; presses < mostPresses; presses++) {
      await tab.press("Tab")
      const focused: Focused | null = await tab.evaluate(FOCUSED)
      if (focused === null) {
        // The page may start with focus midway, so one walk goes off the end and comes round.
        if (++timesOffTheEnd >= 2) break
        continue
      }
      const control = focused.stop || focused.name
      if (control === first && reached.size >= Math.min(2, expected.length)) break
      first ||= control
      repeats = control === previous ? repeats + 1 : 0
      previous = control
      if (focused.stop) reached.add(focused.stop)
      if (repeats >= (focused.isPlayer ? 12 : 2)) {
        await note("keyboard-trap", `Tab stays on ${focused.name}`)
        break
      }
      if (focused.isHidden) continue
      if (!focused.onScreen) await note("focus-off-screen", focused.name)
      if (!focused.showsFocus) await note("focus-not-visible", focused.name)
      if (focused.coveredBy) await note("focus-covered", `${focused.name} is under ${focused.coveredBy}`)
    }
    const missed = expected.filter((stop) => !reached.has(stop))
    if (missed.length > 0) {
      const names: ReadonlyArray<string> = await tab.evaluate(namesOfStops(missed.slice(0, 5)))
      await note(
        "not-reachable",
        `Tab misses ${missed.length} of ${expected.length} controls, such as ${names.join(", ")}`
      )
    }
    if (expected.length === 0) await note("not-reachable", "Tab has nothing to reach")
    ledger.did("keyboard", name, width)
    return expected.length
  }

  /** Each sheet opens with Enter, holds focus, has no violations, closes with Escape and returns focus. */
  async sheets({ name, path }: Page, width: number, prepare = "") {
    const { tab, ledger } = this
    const reload = async () => {
      await tab.open(path)
      await tab.evaluate(prepare)
    }
    const expanded: Array<string> = []
    await reload()
    const openers: number = await tab.evaluate(COUNT_OPENERS)
    for (let index = 0; index < openers; index++) {
      if (index > 0) await reload()
      const opener: string = await tab.evaluate(focusOpener(index))
      const note = async (detail: string) =>
        void ledger.findings.push({
          kind: "sheet",
          page: name,
          width,
          detail: `${opener || `opener ${index}`}: ${detail}`,
          capture: await tab.capture(`sheet-${name}-${width}-${index}`)
        })
      if (!opener) {
        await note("it was gone when its turn came")
        continue
      }
      if (await tab.evaluate(`!!document.querySelector("dialog[open]")`)) {
        await note("a dialog was already open")
        continue
      }
      await tab.press("Enter")
      const opened = await becomes(tab, `!!document.querySelector("dialog[open]")`)
      if (!opened) {
        const isExpanded = `document.querySelector("[data-e2e-opener]")?.getAttribute("aria-expanded") === "true"`
        if (await tab.evaluate(isExpanded)) expanded.push(opener)
        else await note("Enter did not open it")
        continue
      }
      if (!(await tab.evaluate(`!!document.activeElement?.closest("dialog[open]")`))) {
        await note("focus is not inside the sheet when it opens")
      }
      await this.noteViolations(`${name}, ${opener} open`, width)
      if (!(await holdsFocus(tab))) await note("Tab leaves the open sheet")
      await tab.press("Escape")
      if (!(await becomes(tab, `!document.querySelector("dialog[open]")`))) await note("Escape did not close it")
      else if (!(await tab.evaluate(`document.activeElement?.matches("[data-e2e-opener]")`))) {
        await note("focus does not return to the opener when it closes")
      }
    }
    ledger.did("sheets", name, width)
    return { openers, expanded }
  }

  /** The page is loaded with reduced motion asked for, so nothing long or endless may be running. */
  async reducedMotion({ name, path }: Page, width: number, prepare = "") {
    await this.tab.open(path)
    await this.tab.evaluate(prepare)
    const moving: ReadonlyArray<string> = await this.tab.evaluate(RUNNING_ANIMATIONS)
    this.ledger.did("motion", name, width)
    if (moving.length === 0) return
    const capture = await this.tab.capture(`motion-${name}-${width}`)
    this.ledger.findings.push({ kind: "reduced-motion", page: name, width, detail: moving.join(", "), capture })
  }
}

/** The page may add to its address, as chat does with its conversation. */
const isSamePage = (asked: string, landed: string) => {
  const want = new URL(asked, "http://page")
  const have = new URL(landed, "http://page")
  return want.pathname === have.pathname && [...want.searchParams].every(([k, v]) => have.searchParams.get(k) === v)
}

const becomes = async (tab: Tab, expression: string): Promise<Json> => {
  for (const deadline = Date.now() + 2500; Date.now() < deadline; await Bun.sleep(40)) {
    if (await tab.evaluate(expression)) return true
  }
  return false
}

const holdsFocus = async (tab: Tab) => {
  for (let presses = 0; presses < 12; presses++) {
    await tab.press("Tab")
    const inside = `!!document.activeElement?.closest("dialog[open]") || document.activeElement === document.body`
    if (!(await tab.evaluate(inside))) return false
  }
  return true
}

export const checkMatrix = async (matrix: Matrix, signedIn: PageChecks, signedOut: PageChecks) => {
  for (const page of matrix.pages) {
    const checks = page.signedOut ? signedOut : signedIn
    for (const width of matrix.widths) {
      for (const theme of matrix.themes) await checks.cell(page, width, theme)
      if (isPhone(width)) await checks.phoneLayout(page, width)
      if (!isWalked(width)) continue
      await checks.tab.setScreen(width, { touch: false })
      const stops = await checks.keyboard(page, width)
      const sheets = await checks.sheets(page, width)
      checks.ledger.walks.push({ page: page.name, width, stops, ...sheets })
      await checks.tab.setScreen(width, { reducedMotion: true, touch: false })
      await checks.reducedMotion(page, width)
    }
    console.log(`checked ${page.name}`)
  }
}
