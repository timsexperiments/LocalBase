// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The README's pictures. Copy them from the results into docs/images. */
import type { Tab } from "./tab.ts"

const SCREENSHOTS = { chat: "/app/chat?new=1", "get-models": "/app/models/get" }

export const takeScreenshots = async (tab: Tab) => {
  await tab.setScreen(1280, { reducedMotion: true })
  for (const [name, path] of Object.entries(SCREENSHOTS)) {
    await tab.open(path)
    console.log(await tab.capture(name))
  }
}
