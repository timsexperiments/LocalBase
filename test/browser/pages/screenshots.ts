// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The README's pictures, light and dark. Copy them from the results into docs/images. */
import { END_TRANSITIONS } from "./inPage.ts"
import { keepChats, sendMessage } from "./journey.ts"
import { attached, chooser } from "./pdfJourneys.ts"
import type { Tab } from "./tab.ts"
import { ended, read, search, searchingChat } from "./webJourneys.ts"

const PLAN = `Saturday walk to Harbor Point

10:30  Meet at the car park
11:00  Cross the causeway
13:00  Lunch at the lighthouse
`
const ANSWER = `Not at 11:00. High water is at 13:25 on Saturday [1], and the causeway is safe only near low water [2]. Go in the evening instead:

| Time | Plan |
| --- | --- |
| 17:30 | Cross the causeway |
| 18:00 | Supper at the lighthouse |
| 20:30 | Be back across |`

/** A chat that read a file and the web before it answered. */
const showChat = async (tab: Tab, dir: string) => {
  await keepChats(tab, true)
  await searchingChat(tab, "auto", search("Harbor Point tides and causeway guide"), read(1), ANSWER)
  await chooser(tab, dir, "[data-attach-input]")("saturday walk.txt", new TextEncoder().encode(PLAN))
  await tab.until("the file", attached("saturday walk.txt"))
  await sendMessage(tab, "Does my plan for Saturday work with the tides?")
  await ended(tab, "Be back across")
}

export const takeScreenshots = async (tab: Tab, dir: string) => {
  const pictures = { chat: () => showChat(tab, dir), "get-models": () => tab.open("/app/models/get") }
  for (const [name, show] of Object.entries(pictures)) {
    await tab.setScreen(1280, { reducedMotion: true })
    await show()
    await tab.evaluate("document.activeElement.blur()")
    for (const [theme, file] of [
      ["light", name],
      ["dark", `${name}-dark`]
    ] as const) {
      await tab.setScreen(1280, { theme, reducedMotion: true })
      await tab.settle()
      await tab.evaluate(END_TRANSITIONS)
      console.log(await tab.capture(file))
    }
  }
}
