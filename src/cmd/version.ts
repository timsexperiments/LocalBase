// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `version`: exactly which build this is. Bare --version stays the number alone. */
import { Effect } from "effect"
import type { Cmd } from "./common.ts"
import { struct } from "../shared/json.ts"
import { builtWithTestKey } from "../upgrade/testkey.ts"
import { type Build, format, get } from "../version/version.ts"

export const buildJSON = (): Build => struct(get())

export const versionCommand = (): Cmd => ({
  name: "version",
  summary: "Show this build's version, commit, date and runtime",
  run: (c) =>
    Effect.sync(() => {
      if (!c.global.json) {
        c.info`LocalBase ${format(get())}`
        if (builtWithTestKey()) c.info`Built with the test signing key: not for release.`
      }
      return buildJSON()
    })
})
