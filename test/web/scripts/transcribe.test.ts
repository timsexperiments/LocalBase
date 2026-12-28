// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Finding a language to transcribe in. */
import { expect, test } from "bun:test"
import { script, useGlobals } from "./support.ts"

const globals = useGlobals()

test.each([
  ["Spanish", "es", "span"],
  ["Spanish", "es", " ES "],
  ["Spanish", "es", "espanol"],
  ["Vietnamese", "vi", "Tiếng"],
  ["Czech", "cs", "cestina"]
])("%s (%s) is found by %p, and not by another's name", async (name, code, typed) => {
  const quiet = { addEventListener: () => {}, querySelector: () => null, querySelectorAll: () => [] }
  globals({ document: quiet, window: quiet })
  const { languageMatches } = await script("transcribe")
  expect([languageMatches(name, code, typed), languageMatches("German", "de", typed)]).toEqual([true, false])
})
