// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Columns of text. A width counts characters, not UTF-16 units. */

const width = (s: string): number => [...s].length

export const padRight = (s: string, n: number): string => s + " ".repeat(Math.max(0, n - width(s)))
export const padLeft = (s: string, n: number): string => " ".repeat(Math.max(0, n - width(s))) + s

/** Rows as lines, two spaces between columns; the last cell of a row isn't padded. */
export const tableLines = (rows: ReadonlyArray<ReadonlyArray<string>>): Array<string> => {
  const widths: Array<number> = []
  for (const row of rows) {
    row.slice(0, -1).forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, width(cell))
    })
  }
  return rows.map((row) =>
    row.map((cell, i) => (i < row.length - 1 ? padRight(cell, widths[i] ?? 0) : cell)).join("  ")
  )
}
