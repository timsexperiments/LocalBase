// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a run checked and what it found. */
import { CHAT } from "../gateway.ts"

export interface Page {
  readonly name: string
  readonly path: string
  /** Pages shown before signing in have no navigation. */
  readonly signedOut?: true
}

export const ALL_PAGES: ReadonlyArray<Page> = [
  { name: "signin", path: "/app/login", signedOut: true },
  { name: "signin-used-link", path: "/app/login/once#token=used", signedOut: true },
  { name: "chat", path: "/app/chat" },
  { name: "welcome", path: "/app/welcome" },
  { name: "welcome-choose", path: "/app/welcome/choose" },
  { name: "studio", path: "/app/studio" },
  { name: "image", path: "/app/studio/image" },
  { name: "video", path: "/app/studio/video" },
  { name: "speech", path: "/app/studio/speech" },
  { name: "transcribe", path: "/app/studio/transcribe" },
  { name: "decisions", path: "/app/studio/decisions" },
  { name: "search", path: "/app/studio/search" },
  { name: "models", path: "/app/models" },
  { name: "get", path: "/app/models/get" },
  { name: "running", path: "/app/models/running" },
  { name: "voices", path: "/app/voices" },
  { name: "connect", path: "/app/connect" },
  { name: "settings", path: "/app/settings" },
  { name: "usage", path: "/app/usage" },
  { name: "tools", path: "/app/tools" },
  { name: "model", path: `/app/models/m/${CHAT}` },
  { name: "import", path: "/app/models/import" },
  { name: "backends", path: "/app/backends" },
  { name: "admin-people", path: "/app/admin?section=people" },
  { name: "admin-access", path: "/app/admin?section=access" },
  { name: "admin-keys", path: "/app/admin?section=keys" },
  { name: "not-found", path: "/app/nope" }
]

export interface Matrix {
  readonly pages: ReadonlyArray<Page>
  readonly widths: ReadonlyArray<number>
  readonly themes: ReadonlyArray<string>
}

export const isPhone = (width: number) => width >= 360 && width <= 430
/** The widths at which each page is walked with the keyboard: a phone's and a desktop's. */
export const isWalked = (width: number) => width === 390 || width === 1280

const CELL_CHECKS = ["landed", "overflow", "axe", "page errors"] as const
const PAGE_CHECKS = ["keyboard", "sheets", "motion"] as const
export type CheckName = (typeof CELL_CHECKS)[number] | (typeof PAGE_CHECKS)[number] | "phone layout"

export const checkId = (check: CheckName, page: string, width: number, theme?: string) =>
  `${check}: ${page} at ${width}${theme === undefined ? "" : ` ${theme}`}`

/** Every check a matrix should record. A section that quietly did not run shows as missing. */
export const expectedChecks = ({ pages, widths, themes }: Matrix) =>
  pages.flatMap(({ name }) =>
    widths.flatMap((width) => [
      ...themes.flatMap((theme) => CELL_CHECKS.map((check) => checkId(check, name, width, theme))),
      ...(isPhone(width) ? [checkId("phone layout", name, width)] : []),
      ...(isWalked(width) ? PAGE_CHECKS.map((check) => checkId(check, name, width)) : [])
    ])
  )

export interface Finding {
  readonly kind: string
  readonly page: string
  readonly width?: number
  readonly theme?: string
  readonly detail: string
  readonly capture?: string
}

/** How far a page's keyboard walk got, and what its sheet openers did. */
export interface Walk {
  readonly page: string
  readonly width: number
  readonly stops: number
  readonly openers: number
  /** Openers that expanded something in the page rather than opening a dialog. */
  readonly expanded: ReadonlyArray<string>
}

export class Ledger {
  readonly findings: Array<Finding> = []
  readonly ran = new Set<string>()
  readonly walks: Array<Walk> = []

  did(check: CheckName, page: string, width: number, theme?: string) {
    this.ran.add(checkId(check, page, width, theme))
  }

  missing(expected: ReadonlyArray<string>) {
    return expected.filter((check) => !this.ran.has(check))
  }
}
