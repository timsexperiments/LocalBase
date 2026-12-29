// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Replies that run out of room, and a model that can think first or not. */
import { click, IS_SENDING, type Journey, keepChats, need, openNewChat, sendMessage } from "./journey.ts"
import type { Tab } from "./tab.ts"
import { ended, inEachTheme, LAST } from "./webJourneys.ts"

const NOTE = `${LAST}?.querySelector("[data-key=cut] .step-line")?.textContent`
const BUTTONS = `[...${LAST}.querySelectorAll("[data-key=cut] button")].map((b) => b.textContent).join(", ")`
const MESSAGES = `document.querySelectorAll("[data-messages] article").length`
const STOPS = "This answer ran out of room and stops here."
const THOUGHT = "The model used all its room for thinking, so there is no answer yet."
const SWITCH = `document.querySelector("dialog[open] [data-think-switch]")`

const press = (tab: Tab, words: string) =>
  tab.evaluate(
    `[...${LAST}.querySelectorAll("button")].find((b) => b.textContent === ${JSON.stringify(words)}).click()`
  )
const needNote = async (tab: Tab, line: string, buttons: string) => {
  await tab.until(`"${line}"`, `${NOTE} === ${JSON.stringify(line)} && !(${IS_SENDING})`, 30_000)
  const offered: string = await tab.evaluate(BUTTONS)
  need(offered === buttons, `it offers ${offered}`)
}
const reload = async (tab: Tab) => tab.open(await tab.evaluate("location.pathname + location.search"))
const needNoNote = async (tab: Tab) => {
  need((await tab.evaluate(`!!(${NOTE})`)) === false, "a whole reply says that it stopped early")
  need((await tab.evaluate(MESSAGES)) === 2, "another message was added")
  need((await tab.evaluate(`!!document.querySelector(".versions")`)) === false, "the part it went on from is a version")
}

const PARTS = [
  "Prices:\n\n| Fruit | Price |\n| --- | --- |\n| App",
  "le | 3 |\n\n```js\nconst to",
  "tal = 3;\n```\n\nDone."
]

const openSheet = async (tab: Tab) => {
  await tab.evaluate(click("[data-open-picker]"))
  await tab.until("the switch for thinking", `!!${SWITCH}`)
}

export const ROOM_JOURNEYS: ReadonlyArray<Journey> = [
  {
    name: "a reply that ran out of room says so, also after a reload, and goes on inside a table and code",
    run: async ({ tab, checks }) => {
      const kept = await keepChats(tab, true)
      await openNewChat(tab)
      await sendMessage(tab, `fake:room ${PARTS.join("¦")}`)
      await needNote(tab, STOPS, "Continue")
      for (const width of [320, 1280]) {
        await tab.setScreen(width)
        await checks.noteViolations("a reply that ran out of room", width)
      }
      await inEachTheme(tab, "room-cut")
      await reload(tab)
      await needNote(tab, STOPS, "Continue")
      await press(tab, "Continue")
      await tab.until("the table's row", `${LAST}.querySelector("tbody")?.textContent.replace(/\\s/g, "") === "Apple3"`)
      await needNote(tab, STOPS, "Continue")
      await press(tab, "Continue")
      await ended(tab, "Done.")
      const code: string = await tab.evaluate(`${LAST}.querySelector(".reply pre code").textContent`)
      need(code.trim() === "const total = 3;", `the code is ${code}`)
      await needNoNote(tab)
      await reload(tab)
      await ended(tab, "Done.")
      await needNoNote(tab)
      await tab.capture("room-whole")
      await keepChats(tab, kept)
    }
  },
  {
    name: "while another tab goes on from a reply, this one says so and offers nothing, and then has it all",
    run: async ({ tab: a }) => {
      const kept = await keepChats(a, true)
      await openNewChat(a)
      await sendMessage(a, "fake:room Half of ¦it, and the rest.")
      await needNote(a, STOPS, "Continue")
      const chat: string = await a.evaluate("location.pathname + location.search")
      await a.withTabBeside(async (b) => {
        await b.open(chat)
        await needNote(b, STOPS, "Continue")
        const { promise: seen, resolve: goOn } = Promise.withResolvers<void>()
        const letThrough = await b.intercept("*/_localbase/runs/v1/chat/completions", async () => {
          await seen
          return undefined
        })
        await press(b, "Continue")
        const said = `${LAST}.textContent.includes("The reply is arriving in another tab")`
        // It stays on the version it was showing until someone turns to the new one.
        const next = `${LAST}.querySelector(".versions [data-step='1']:not(:disabled)")`
        await a.until("the version being written", `!!${next}`)
        await a.evaluate(`${next}.click()`)
        await a.until("a word about where the reply arrives", said)
        const offered = `!!(${NOTE}) || !!${LAST}.querySelector("[aria-label='Try again for this reply']")`
        need((await a.evaluate(offered)) === false, "something is offered for a reply that is arriving")
        await a.capture("room-elsewhere")
        goOn()
        await ended(b, "Half of it, and the rest.")
        await letThrough()
        await ended(a, "Half of it, and the rest.")
        need((await a.evaluate(said)) === false, "the reply is there, and still said to be arriving")
        await needNoNote(a)
      })
      await keepChats(a, kept)
    }
  },
  {
    name: "a model that can think does so only when asked, for that chat, and never ends without a word",
    run: async ({ tab, checks }) => {
      const kept = await keepChats(tab, true)
      await openNewChat(tab)
      await sendMessage(tab, "fake:thinking It is four.")
      await ended(tab, "It is four.")
      need((await tab.evaluate(`!!(${NOTE})`)) === false, "it thought without being asked to")

      await openNewChat(tab)
      await openSheet(tab)
      need((await tab.evaluate(`${SWITCH}.checked`)) === false, "thinking is on in a new chat")
      await tab.evaluate(`${SWITCH}.click()`)
      for (const width of [320, 1280]) {
        await tab.setScreen(width)
        await checks.noteViolations("the switch for thinking", width)
      }
      await inEachTheme(tab, "think-switch")
      await tab.press("Escape")
      await sendMessage(tab, "fake:thinking It is four.")
      await needNote(tab, THOUGHT, "Answer now, Try again without thinking")
      await inEachTheme(tab, "room-thought")
      await reload(tab)
      await needNote(tab, THOUGHT, "Answer now, Try again without thinking")
      await openSheet(tab)
      need(await tab.evaluate(`${SWITCH}.checked`), "the chat forgot that its model is to think")
      await tab.press("Escape")
      await press(tab, "Answer now")
      await ended(tab, "It is four.")
      await needNoNote(tab)

      await tab.evaluate(click("[aria-label='Try again for this reply']"))
      await needNote(tab, THOUGHT, "Answer now, Try again without thinking")
      await press(tab, "Try again without thinking")
      await ended(tab, "It is four.")
      await openSheet(tab)
      need((await tab.evaluate(`${SWITCH}.checked`)) === false, "thinking is still on")
      await tab.press("Escape")
      await keepChats(tab, kept)
    }
  }
]
