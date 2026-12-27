// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Browser checks against a real gateway over fake backends, in headless Chrome.
 *
 *   test/browser/e2e.sh [--out dir] [--keep]
 *
 * E2E_PART runs one part: journeys, matrix (every page at each width and theme) or people (two people
 * signing in on one browser profile). Two more run only when named: gallery takes a picture of every page
 * and state to look at, and screenshots takes the README's. E2E_PAGES, E2E_WIDTHS and E2E_THEMES,
 * comma-separated, narrow the matrix and the gallery, E2E_STATES picks states of the gallery, and
 * E2E_JOURNEYS picks journeys by a part of their names.
 * LOCALBASE_E2E_CHROME names another Chrome, LOCALBASE_E2E_CACHE the download cache,
 * LOCALBASE_E2E_SCRATCH the parent of the scratch directory and LOCALBASE_TEST_PORTS the ports.
 * lab.ts lists the exit statuses.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { setPriority, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { pinnedChrome, startChrome } from "./chrome.ts"
import { type Gateway, readLog, startGateway } from "./gateway.ts"
import { logProblem } from "./gatewayLog.ts"
import { BROKEN, COULD_NOT_RUN } from "./lab.ts"
import { runSuite } from "./pages/suite.ts"
import { portBlock, watchedProcesses } from "./processes.ts"

const HARD_LIMIT_MS = 15 * 60_000

const { values } = parseArgs({
  options: { out: { type: "string" }, keep: { type: "boolean", default: false } }
})

setPriority(10)
const parent = process.env.LOCALBASE_E2E_SCRATCH ?? tmpdir()
mkdirSync(parent, { recursive: true })
const dir = realpathSync(mkdtempSync(join(parent, "localbase-e2e-")))
const out = resolve(values.out ?? join(parent, "localbase-e2e", new Date().toISOString().replace(/[-:]|\.\d+/g, "")))
mkdirSync(out, { recursive: true })
mkdirSync(join(dir, "bin"))

const processes = watchedProcesses(join(dir, "bin"))
const gateways: Array<Gateway> = []

let ending = false
const end = async (code: number): Promise<never> => {
  if (ending) return new Promise<never>(() => {})
  ending = true
  await processes.stop()
  // The unpacked Chrome is large, and its archive is still in the cache.
  rmSync(join(dir, "chrome"), { recursive: true, force: true })
  if (values.keep || code === COULD_NOT_RUN || code === BROKEN) console.error(`e2e: scratch kept at ${dir}`)
  else rmSync(dir, { recursive: true, force: true })
  process.exit(code)
}
for (const [signal, code] of [
  ["SIGHUP", 129],
  ["SIGINT", 130],
  ["SIGTERM", 143]
] as const) {
  process.on(signal, () => void end(code))
}
setTimeout(() => {
  console.error("e2e: the time limit passed; stopping everything")
  void end(COULD_NOT_RUN)
}, HARD_LIMIT_MS).unref()

/** Fails the run in result.md too, which the check wrote before the log was read. */
const noteInResult = (problem: string) => {
  const path = join(out, "result.md")
  if (!existsSync(path)) return
  const text = readFileSync(path, "utf8").replace(/^# Browser suite: .*/, "# Browser suite: GATEWAY FAILED")
  writeFileSync(path, `${text}\n## Gateway\n\n**Failed:** ${problem}\n`)
}

const gatewayProblem = async (gateway: Gateway) => {
  const code = await gateway.stop()
  return (
    logProblem(readLog(gateway), gateway.keys) ?? (code === 0 ? undefined : `the gateway stopped with status ${code}`)
  )
}

try {
  const takePort = portBlock()
  const chrome = await pinnedChrome(join(dir, "chrome"))
  let code = await runSuite({
    dir,
    out,
    chrome,
    takePort,
    startGateway: async (name, options = {}) => {
      const own = { dir: join(dir, name), bin: join(dir, "bin", name) }
      const gateway = await startGateway({ ...own, processes, takePort, ...options })
      gateways.push(gateway)
      return gateway
    },
    startChrome: async (name, flags) => startChrome(processes, chrome, join(dir, name), await takePort(), flags)
  })
  for (const gateway of gateways) {
    const problem = await gatewayProblem(gateway)
    if (problem === undefined) continue
    console.error(`e2e: ${problem}`)
    noteInResult(problem)
    code = BROKEN
  }
  console.error(`e2e: results in ${out}`)
  await end(code)
} catch (error) {
  console.error(`e2e: the suite stopped: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  await end(COULD_NOT_RUN)
}
