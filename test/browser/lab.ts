// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the driver gives the suite, and what the suite reports back. */
import type { Chrome } from "./chrome.ts"
import type { Gateway, GatewayOptions } from "./gateway.ts"

export interface Lab {
  /** Scratch space, removed after a run that passes. */
  readonly dir: string
  /** Where the results go. */
  readonly out: string
  readonly chrome: Chrome
  readonly takePort: () => Promise<number>
  /** Starts a gateway with its own root. Its log is checked when the run ends. */
  readonly startGateway: (
    name: string,
    options?: Pick<GatewayOptions, "env" | "prepareRoot" | "withoutModels" | "withoutVideo">
  ) => Promise<Gateway>
  /** Starts Chrome with a profile of its own and returns its DevTools address. */
  readonly startChrome: (name: string, flags?: ReadonlyArray<string>) => Promise<string>
}

/** The exit status of a run. */
export const PASSED = 0
/** Findings about the pages: layout, accessibility, keyboard. */
export const FINDINGS = 1
/** The suite could not run. */
export const COULD_NOT_RUN = 2
/** Something that should have been checked was not. */
export const INCOMPLETE = 4
/** Something a person does stopped working, or the gateway crashed or logged a key. */
export const BROKEN = 5
