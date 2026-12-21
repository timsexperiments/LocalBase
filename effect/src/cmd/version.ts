// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `version` (cmd/localbase/version.go): exactly which build this is. Bare --version stays the number alone. */
import { Effect } from "effect"
import type { Cmd } from "./common.ts"
import { goStruct } from "../obs/json.ts"
import { builtWithTestKey } from "../upgrade/testkey.ts"
import { type Build, format, get } from "../version/version.ts"

/** A build as Go's version.Build marshals: its fields in order, modified only when set. */
export const buildJSON = (b: Build): Build =>
  goStruct({
    version: b.version,
    commit: b.commit,
    date: b.date,
    goVersion: b.goVersion,
    ...(b.modified === true ? { modified: true as const } : {})
  })

export const versionCommand = (): Cmd => ({
  name: "version",
  summary: "Show this build's version, commit, date and Go version",
  run: (c) =>
    Effect.sync(() => {
      const b = get()
      if (!c.global.json) {
        c.info`LocalBase ${format(b)}`
        // never a release: DESIGN §33.5
        if (builtWithTestKey()) c.info`Built with the test signing key: not for release.`
      }
      return buildJSON(b)
    })
})
