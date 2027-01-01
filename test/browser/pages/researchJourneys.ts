// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Research in Chat, over a web on loopback and a model that answers as test/support/fakebackend/research.ts says. */
import { click, fill, IS_SENDING, type Journey, need, openNewChat, replyIncludes, sendMessage } from "./journey.ts"
import type { Tab } from "./tab.ts"
import { ended, inEachTheme, LAST, STEPS } from "./webJourneys.ts"

const CARD = `document.querySelector("form[data-research]")`
const button = (text: string, within = CARD) =>
  `[...${within}.querySelectorAll("button")].find((b) => b.textContent === ${JSON.stringify(text)})`
const press = (tab: Tab, text: string) => tab.evaluate(`${button(text)}.click()`)
const cardSays = (tab: Tab, text: string, ms = 20_000) =>
  tab.until(`the card to say ${text}`, `!!${CARD}?.textContent.includes(${JSON.stringify(text)})`, ms)
const QUESTIONS = `[...${CARD}.querySelectorAll("ol textarea")]`
/** How many the gateway holds that no chat has the report of. */
const NOTICE = `document.querySelector("[data-research-next]")`
const HELD = `fetch("/app/api/_localbase/research", { headers: { "x-localbase-ui": "1" } }).then((r) => r.json()).then((b) => b.data.filter((r) => !r.delivered).length)`

/** Asks for research from the globe's sheet, in a new chat. */
const ask = async (tab: Tab, question: string) => {
  await openNewChat(tab)
  await tab.evaluate(click("[data-web-search]"))
  await tab.until("the sheet", `!!document.querySelector("dialog[open]")`)
  await tab.evaluate(`${button("Research my next message", `document.querySelector("dialog[open]")`)}.click()`)
  await tab.until("the notice", `!!document.querySelector("[data-research-next]")`)
  need(
    await tab.evaluate(`${NOTICE}.textContent.includes("not attached files")`),
    "nothing says that attached files aren't read"
  )
  await sendMessage(tab, question)
  await cardSays(tab, "This is what it will look into")
  need(!(await tab.evaluate(`!!document.querySelector("[data-research-next]")`)), "the notice stayed after the message")
}
/** The gateway leaves 20 seconds between searches, so a report takes longer than a reply. */
const reportHere = async (tab: Tab) => {
  await tab.until("the report", replyIncludes("Yes, as far as is known"), 90_000)
  await ended(tab, "Yes, as far as is known")
}

export const RESEARCH_JOURNEYS: ReadonlyArray<Journey> = [
  {
    name: "a research is planned, changed, goes on while its page is away, and ends in a report with sources",
    run: async ({ tab, web }) => {
      const before = web.searches.length
      await ask(tab, "fake:pause 8000 When is high water?")
      need(web.searches.length === before, "it searched before the plan was started")
      need((await tab.evaluate(`${QUESTIONS}.length`)) === 2, "the plan doesn't show its two questions")
      await cardSays(tab, "Searches first for “known things”")
      await inEachTheme(tab, "research-plan")
      await press(tab, "Add a question")
      need(
        await tab.evaluate(`document.activeElement === ${QUESTIONS}.at(-1)`),
        "the new question doesn't have the focus"
      )
      await tab.evaluate(
        `(() => { const q = ${QUESTIONS}.at(-1); q.value = "news from the harbor"; q.dispatchEvent(new Event("input", { bubbles: true })) })()`
      )
      await cardSays(tab, "Searches first for the question as you wrote it")
      await tab.evaluate(`${CARD}.querySelector("[aria-label='Remove question 2']").click()`)
      await press(tab, "Start research")
      await cardSays(tab, "1 page read")
      // Another message, or Esc, is no reason to stop it.
      await tab.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`)
      await sendMessage(tab, "Are you there?")
      await tab.settle()
      need(
        await tab.evaluate(`!!${CARD} && document.querySelector("#chat-input").value === "Are you there?"`),
        "it was stopped, or the message was lost"
      )
      await tab.evaluate(fill("#chat-input", ""))
      await inEachTheme(tab, "research-progress")
      const chat: string = await tab.evaluate("location.pathname + location.search")
      await tab.open("/app/models")
      await tab.open(chat)
      await reportHere(tab)
      need(web.searches.includes("news from the harbor"), "the question that was added wasn't searched for")
      need(!web.searches.includes("other side"), "a question that was removed was searched for")
      const links: Array<string> = await tab.evaluate(
        `[...${LAST}.querySelectorAll(".reply a")].map((a) => a.textContent + " " + a.href)`
      )
      need(
        ["http://tides.example/harbor-point/today", "http://news.example/"].every((url) =>
          links.some((l) => /^\[[12]\] /.test(l) && l.endsWith(` ${url}`))
        ),
        `the report's numbers lead to ${links.join(", ")}`
      )
      const words: string = await tab.evaluate(`${LAST}.textContent`)
      need(!words.includes("evil.example") && !words.includes("hidden-order"), "the report passes on a page's orders")
      need(!web.visits.some((v) => v.url.includes("evil.example")), "it went where a page told it to")
      const steps: Array<string> = await tab.evaluate(STEPS)
      need(
        steps.some((s) => s.startsWith("Searched the web for")) && steps.some((s) => s.startsWith("Read ")),
        steps.join()
      )
      await inEachTheme(tab, "research-report")
      await tab.until("the gateway to let go of it", `${HELD}.then((n) => n === 0)`)
      await tab.open(chat)
      await tab.until("the report after a reload", replyIncludes("Yes, as far as is known"))
      // What comes next in the chat is an ordinary reply.
      await sendMessage(tab, "fake:reply Thank you.")
      await ended(tab, "Thank you.")
    }
  },
  {
    name: "a research can be finished early, stopped, and called off at its plan",
    run: async ({ tab }) => {
      await ask(tab, "fake:pause 2500 Finish early?")
      await tab.evaluate(`${button("Start research")}.focus()`)
      await press(tab, "Start research")
      need(
        await tab.evaluate(`document.activeElement !== document.body`),
        "the button lost the focus when it was pressed"
      )
      await cardSays(tab, "Finish now")
      need(
        await tab.evaluate(`document.activeElement === document.querySelector("#chat-log")`),
        "the focus is lost after the start"
      )
      await tab.until("something to write up", `${button("Finish now")}?.disabled === false`, 30_000)
      await press(tab, "Finish now")
      await reportHere(tab)

      await ask(tab, "fake:pause 2500 Stop it?")
      await press(tab, "Start research")
      await tab.until("something to write up", `${button("Finish now")}?.disabled === false`, 30_000)
      await tab.evaluate(click("[data-stop]"))
      await cardSays(tab, "Write up what was found")
      await inEachTheme(tab, "research-stopped")
      await press(tab, "Delete it")
      await tab.until("it to stop", `!(${IS_SENDING}) && !${CARD}`)
      need(
        await tab.evaluate(`${LAST}.textContent.includes("Interrupted")`),
        "the reply doesn't say it was interrupted"
      )

      await ask(tab, "Call it off?")
      await press(tab, "Cancel")
      await tab.until("it to stop", `!(${IS_SENDING}) && !${CARD}`)
      await tab.until("the gateway to let go of them", `${HELD}.then((n) => n === 0)`)

      // A question that is edited is still one to research, unless the person takes that back.
      const edit = `[...document.querySelectorAll("[aria-label='Edit your message']")].at(-1).click()`
      await tab.evaluate(edit)
      await tab.until("the notice while it is edited", `!!${NOTICE}`)
      await tab.evaluate(click("[data-cancel-edit]"))
      await tab.until("the notice to go with the edit", `!${NOTICE}`)
      await tab.evaluate(edit)
      await tab.until("the notice while it is edited", `!!${NOTICE}`)
      await sendMessage(tab, "Call it off again?")
      await cardSays(tab, "This is what it will look into")
      need(await tab.evaluate(`!${NOTICE}`), "the notice stayed after the edited question")
      await press(tab, "Cancel")
      await tab.until("it to stop", `!(${IS_SENDING}) && !${CARD}`)
      await tab.evaluate(edit)
      await tab.until("the notice while it is edited", `!!${NOTICE}`)
      await tab.evaluate(`${button("Cancel", NOTICE)}.click()`)
      await sendMessage(tab, "fake:reply An ordinary answer.")
      await ended(tab, "An ordinary answer.")
    }
  },
  {
    name: "a research outlasts a session that ends, and the same reply goes on after",
    run: async ({ tab }) => {
      await ask(tab, "fake:pause 2500 Signed out?")
      await press(tab, "Start research")
      await cardSays(tab, "Reading pages")
      const chat: string = await tab.evaluate("location.pathname + location.search")
      await tab.evaluate(`(() => {
        const ask = window.fetch;
        window.fetch = (path, init) => String(path).includes("/research/") ? Promise.resolve(Response.json({}, { status: 401 })) : ask(path, init);
      })()`)
      await tab.until(
        "the session to end",
        `document.querySelector("[data-error-box]").textContent.includes("Your session ended")`
      )
      await tab.open(chat)
      await reportHere(tab)
      need(
        (await tab.evaluate(`document.querySelectorAll("[data-messages] article").length`)) === 2,
        "the report came as another reply"
      )
    }
  },
  {
    name: "another chat answers while a research goes on, which is offered when its own chat is gone",
    run: async ({ tab }) => {
      await ask(tab, "fake:pause 5000 Still there?")
      await press(tab, "Start research")
      await cardSays(tab, "Reading pages")
      await tab.evaluate(click("[data-new-chat]"))
      await tab.until("the new chat", `document.querySelector("#chat-title").textContent === "New chat"`)
      await sendMessage(tab, "fake:reply In between.")
      await tab.until("the other reply", replyIncludes("In between."), 30_000)
      // As when the tab was closed and its chats weren't kept.
      await tab.evaluate(`sessionStorage.clear()`)
      await tab.open("/app/models")
      await tab.evaluate("sessionStorage.clear()")
      await openNewChat(tab)
      const box = `document.querySelector("[data-error-box]")`
      await tab.until("the offer", `!!${box}?.textContent.includes("Still there?")`)
      await inEachTheme(tab, "research-offer")
      await tab.evaluate(`${button("Open it as a new chat", box)}.click()`)
      await reportHere(tab)
      need(
        await tab.evaluate(`document.querySelector("#chat-title").textContent.includes("Still there")`),
        "the new chat has another title"
      )
    }
  }
]
