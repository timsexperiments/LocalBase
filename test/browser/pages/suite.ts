// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Runs the parts of the suite that were asked for and writes result.md and findings.json. */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { axeSource } from "../chrome.ts"
import { startWeb } from "../web.ts"
import { BROKEN, FINDINGS, INCOMPLETE, type Lab, PASSED } from "../lab.ts"
import { CHAT_JOURNEYS } from "./chatJourneys.ts"
import { showGallery } from "./gallery.ts"
import { type Outcome, type Setting, travel } from "./journey.ts"
import { JOURNEYS, makeLongPromptPicture, SIGN_IN } from "./journeys.ts"
import { ALL_PAGES, expectedChecks, Ledger, type Matrix } from "./ledger.ts"
import { checkMatrix, PageChecks } from "./matrix.ts"
import { checkPeople } from "./people.ts"
import { MODEL_JOURNEYS } from "./modelsJourneys.ts"
import { OFFICE_JOURNEYS } from "./officeJourneys.ts"
import { PDF_JOURNEYS } from "./pdfJourneys.ts"
import { RECORDING_JOURNEYS } from "./recordingJourneys.ts"
import { report, type Results } from "./report.ts"
import { RESEARCH_JOURNEYS } from "./researchJourneys.ts"
import { ROOM_JOURNEYS } from "./roomJourneys.ts"
import { takeScreenshots } from "./screenshots.ts"
import { SEARCH_JOURNEYS } from "./searchJourneys.ts"
import { selfTest } from "./selfTest.ts"
import { STEP_JOURNEYS } from "./stepJourneys.ts"
import { STUDIO_JOURNEYS } from "./studioJourneys.ts"
import { openBrowser } from "./tab.ts"
import { TOOL_JOURNEYS } from "./toolJourneys.ts"
import { WEB_JOURNEYS } from "./webJourneys.ts"

const PARTS = ["journeys", "matrix", "people", "gallery", "screenshots"]

const list = (name: string) => process.env[name]?.split(",").filter((item) => item !== "")

const matrixFromEnv = (everyWidth: ReadonlyArray<number>): Matrix => {
  const only = list("E2E_PAGES")
  return {
    pages: only === undefined ? ALL_PAGES : ALL_PAGES.filter(({ name }) => only.includes(name)),
    widths: list("E2E_WIDTHS")?.map(Number) ?? everyWidth,
    themes: list("E2E_THEMES") ?? ["light", "dark"]
  }
}

const chosenJourneys = () => {
  const all = [
    ...JOURNEYS,
    ...CHAT_JOURNEYS,
    ...MODEL_JOURNEYS,
    ...STUDIO_JOURNEYS,
    ...SEARCH_JOURNEYS,
    ...PDF_JOURNEYS,
    ...OFFICE_JOURNEYS,
    ...RECORDING_JOURNEYS,
    ...WEB_JOURNEYS,
    ...RESEARCH_JOURNEYS,
    ...TOOL_JOURNEYS,
    ...ROOM_JOURNEYS,
    ...STEP_JOURNEYS
  ]
  const only = list("E2E_JOURNEYS")
  return only === undefined ? all : all.filter(({ name }) => only.some((part) => name.includes(part)))
}

const exitCode = ({ missing, outcomes, ledger }: Results) => {
  if (missing.length > 0) return INCOMPLETE
  if (outcomes.some(({ failure }) => failure !== undefined)) return BROKEN
  return ledger.findings.length > 0 ? FINDINGS : PASSED
}

const checkApp = async (lab: Lab, withJourneys: boolean, matrix: Matrix | undefined) => {
  const axe = await axeSource(join(lab.dir, "axe"))
  using web = startWeb()
  const gateway = await lab.startGateway("app", { env: web.env })
  const saved = await fetch(`${gateway.base}/_localbase/web-search`, {
    method: "POST",
    headers: { authorization: `Bearer ${gateway.keys[0]}`, "content-type": "application/json" },
    body: JSON.stringify({ action: "save", address: web.search })
  })
  if (!saved.ok) throw new Error(`the search service wasn't saved: ${await saved.text()}`)
  const { version, openTab } = await openBrowser(await lab.startChrome("app"), gateway.base, lab.out)
  if (lab.chrome.pin !== undefined && !version.endsWith(`/${lab.chrome.pin.version}`)) {
    throw new Error(`Chrome says it is ${version}, and the pin is ${lab.chrome.pin.version}`)
  }

  const ledger = new Ledger()
  const tab = await openTab()
  const checks = new PageChecks(tab, ledger, axe)
  const setting: Setting = { gateway, tab, checks, openTab, dir: lab.dir, web }
  const signedIn = await travel(SIGN_IN.name, tab, () => SIGN_IN.run(setting))
  if (signedIn.failure !== undefined) throw new Error("signing in failed, so nothing else can run")
  const outcomes: Array<Outcome> = [signedIn]
  if (process.env.E2E_PART === "screenshots") await takeScreenshots(tab, lab.dir)
  if (withJourneys) {
    for (const { name, run } of chosenJourneys()) outcomes.push(await travel(name, tab, () => run(setting)))
  }

  let proved: ReadonlyArray<string> = []
  if (matrix !== undefined) {
    const signedOut = await openTab()
    proved = await selfTest(signedOut, axe)
    await makeLongPromptPicture(tab)
    await checkMatrix(matrix, checks, new PageChecks(signedOut, ledger, axe))
  }
  return { browser: version, ledger, outcomes, proved }
}

/** Returns the run's exit status. */
export const runSuite = async (lab: Lab) => {
  const began = Date.now()
  const part = process.env.E2E_PART
  if (part && !PARTS.includes(part)) throw new Error(`E2E_PART is one of ${PARTS.join(", ")}, not ${part}`)
  const wants = (name: string) => !part || part === name

  const matrix = wants("matrix") ? matrixFromEnv([320, 360, 390, 430, 768, 1280]) : undefined
  const nothing = { browser: "Chrome", ledger: new Ledger(), outcomes: [], proved: [] }
  if (part === "gallery")
    return showGallery(lab, matrixFromEnv([390, 1440]), await axeSource(join(lab.dir, "axe")), list("E2E_STATES"))
  const app = part === "people" ? nothing : await checkApp(lab, wants("journeys"), matrix)
  const people = wants("people") ? await checkPeople(lab, app.ledger) : []

  const results: Results = {
    ...app,
    outcomes: [...app.outcomes, ...people],
    chrome: lab.chrome,
    seconds: (Date.now() - began) / 1000,
    matrix,
    missing: matrix === undefined ? [] : app.ledger.missing(expectedChecks(matrix))
  }
  const { outcomes, missing, ledger } = results
  const text = report(results)
  writeFileSync(join(lab.out, "result.md"), text)
  writeFileSync(
    join(lab.out, "findings.json"),
    JSON.stringify({ outcomes, missing, findings: ledger.findings }, null, 1)
  )
  console.log(text.split("\n## Findings\n")[0])
  return exitCode(results)
}
