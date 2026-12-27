// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** result.md: what ran, what passed and what was found. */
import type { Chrome } from "../chrome.ts"
import type { Outcome } from "./journey.ts"
import type { Finding, Ledger, Matrix } from "./ledger.ts"

export interface Results {
  readonly browser: string
  readonly chrome: Chrome
  readonly seconds: number
  readonly outcomes: ReadonlyArray<Outcome>
  /** Undefined when only the journeys ran. */
  readonly matrix: Matrix | undefined
  readonly ledger: Ledger
  readonly missing: ReadonlyArray<string>
  /** What the checks were shown and caught. */
  readonly proved: ReadonlyArray<string>
}

const LISTED = 100

const table = (head: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string | number>>) =>
  [head, head.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n")

const listed = (lines: ReadonlyArray<string>) => [
  ...lines.slice(0, LISTED).map((line) => `- ${line}`),
  ...(lines.length > LISTED ? [`- and ${lines.length - LISTED} more, in findings.json`] : [])
]

const title = ({ missing, outcomes, ledger }: Results) => {
  if (missing.length > 0) return "INCOMPLETE"
  if (outcomes.some(({ failure }) => failure !== undefined)) return "BROKEN"
  return ledger.findings.length > 0 ? "FINDINGS" : "PASS"
}

const mark = (findings: ReadonlyArray<Finding>) =>
  [
    ["O", /^overflow/],
    ["A", /^axe/],
    ["E", /^page-error/]
  ]
    .filter(([, kind]) => findings.some((finding) => (kind as RegExp).test(finding.kind)))
    .map(([letter]) => letter)
    .join("") || "."

const cells = ({ pages, widths, themes }: Matrix, { findings }: Ledger) =>
  table(
    ["page", ...widths.map(String)],
    pages.map(({ name }) => [
      name,
      ...widths.map((width) =>
        themes
          .map((theme) => mark(findings.filter((f) => f.page === name && f.width === width && f.theme === theme)))
          .join(" / ")
      )
    ])
  )

/** One line for each finding, naming every width and theme it was seen at. */
const findingLines = (findings: ReadonlyArray<Finding>) => {
  const groups = new Map<string, Array<Finding>>()
  for (const finding of findings) {
    const line = `**${finding.kind}**, ${finding.page}: ${finding.detail}`
    groups.set(line, [...(groups.get(line) ?? []), finding])
  }
  return [...groups]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([finding, seen]) => {
      const where = seen.map(({ width, theme }) => [width, theme].filter(Boolean).join(" ")).join(", ")
      return `${finding} (at ${where}; [capture](${seen[0]!.capture}))`
    })
}

export const report = (results: Results) => {
  const { browser, chrome, seconds, outcomes, matrix, ledger, missing, proved } = results
  const failed = outcomes.filter(({ failure }) => failure !== undefined)
  const pinned =
    chrome.pin === undefined
      ? "not pinned, so its version floats"
      : `unpacked for this run from an archive that matches its pin, sha256 \`${chrome.pin.sha256}\``
  return [
    `# Browser suite: ${title(results)}`,
    "",
    `Headless ${browser}, ${pinned}. ${seconds.toFixed(0)} s. ${outcomes.length - failed.length} of ${outcomes.length} journeys passed, ${ledger.findings.length} findings.`,
    "",
    "## What ran",
    "",
    `${ledger.ran.size} page checks. **Missing: ${missing.length}.**`,
    ...listed(missing),
    ...(proved.length > 0 ? ["", `The checks were shown each of these and caught it: ${proved.join("; ")}.`] : []),
    ...(ledger.walks.length > 0
      ? [
          "",
          table(
            ["page", "width", "Tab stops", "sheet openers", "of them, expanded in the page"],
            ledger.walks.map((walk) => [
              walk.page,
              walk.width,
              walk.stops,
              walk.openers,
              walk.expanded.join(", ") || "-"
            ])
          )
        ]
      : []),
    "",
    "## Journeys",
    "",
    table(
      ["journey", "result", "ms"],
      outcomes.map(({ name, failure, ms }) => [name, failure === undefined ? "pass" : "**FAIL**", ms])
    ),
    ...failed.flatMap(({ name, failure }) => ["", `**${name}**`, "", "```", failure!, "```"]),
    ...(matrix === undefined
      ? []
      : [
          "",
          "## Pages",
          "",
          "Each cell is one result per theme: `.` is clean, `O` overflows, `A` has accessibility violations, `E` has a page error.",
          "",
          cells(matrix, ledger)
        ]),
    ...(ledger.findings.length > 0 ? ["", "## Findings", "", ...listed(findingLines(ledger.findings))] : []),
    ""
  ].join("\n")
}
