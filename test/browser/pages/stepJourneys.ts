// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a reply shows of its tools: the rows of what was done, and the note on a call written as text. */
import { MODELS } from "../gateway.ts"
import { click, IS_SENDING, type Journey, keepChats, need, openNewChat, sendMessage } from "./journey.ts"
import type { Tab } from "./tab.ts"
import {
  ended,
  forget,
  inEachTheme,
  LAST,
  nextSteps,
  read,
  search,
  SEARCH_KEY,
  searchingChat,
  STEPS
} from "./webJourneys.ts"

/** What Gemma 4 wrote when it wanted to search and couldn't. */
const WRITTEN = `<|tool_call>call:google_search:search{queries:["ferry times today", "harbor point ferry"]}<tool_call|>`
const NOTE = `${LAST}.querySelector("[data-key=note]")`
const GROUP = `${LAST}.querySelector("[data-key=group] > summary")`
const GLOBE = `document.querySelector("[data-web-search]").getAttribute("aria-label")`
const button = (words: string) =>
  `[...${LAST}.querySelectorAll("button")].find((b) => b.textContent === ${JSON.stringify(words)})`
const TURN_ON = button("Turn on web search, asking me first, and try again")

/** Notes from now on whether the page ever shows a part of a call, at any drawing of it. */
const watchForMarkup = (tab: Tab) =>
  tab.evaluate(`{
    window.leaked = [];
    const look = () => {
      const text = document.body.innerText;
      if (/<\\||tool_call|call:|queries/.test(text)) window.leaked.push(text.match(/.{0,20}(?:<\\||tool_call|call:|queries).{0,20}/)[0]);
    };
    new MutationObserver(look).observe(document.querySelector("[data-messages]"), { childList: true, characterData: true, subtree: true });
  }`)

const written = (width: number): Journey => ({
  name: `a call written as text is never shown, says why nothing happened, and one tap searches at ${width}`,
  run: async ({ tab, web, checks }) => {
    const kept = await keepChats(tab, true)
    await tab.setScreen(width)
    await searchingChat(tab, "ask", `Let me look.\n\n${WRITTEN}`)
    // The person's way of searching is to be asked first. This chat has search off.
    await tab.evaluate(click("[data-web-search]"))
    await tab.until("the sheet", `!!document.querySelector("dialog[open] [data-web-switch]")`)
    await tab.evaluate(`document.querySelector("[data-web-switch]").click()`)
    await tab.press("Escape")
    need((await tab.evaluate(GLOBE)) === "Web search: off", "web search isn't off")
    const from = web.searches.length
    await watchForMarkup(tab)
    await sendMessage(tab, "When does the ferry leave?")
    await tab.until("the note", `!!${NOTE} && !(${IS_SENDING})`, 30_000)
    const line = `${NOTE}.querySelector(".step-line").textContent`
    const says: string = await tab.evaluate(line)
    need(says === "The model tried to search the web, but web search is off in this chat.", `the note says ${says}`)
    need((await tab.evaluate(`${LAST}.querySelector(".reply").innerText`)).trim() === "Let me look.", "words were lost")
    const leaked: ReadonlyArray<string> = await tab.evaluate("window.leaked")
    need(leaked.length === 0, `the page showed ${leaked[0]}`)
    need(web.searches.length === from, "a call in the text was run")
    await checks.noteViolations("a call written as text", width)
    await inEachTheme(tab, `written-call-${width}`)
    await tab.setScreen(width)

    await tab.evaluate(`${NOTE}.querySelector("summary").focus()`)
    await tab.press("Enter")
    need(
      await tab.evaluate(`${NOTE}.querySelector("pre").innerText.includes("google_search")`),
      "the text can't be read"
    )
    await checks.noteViolations("the text of a call", width)
    await tab.capture(`written-call-open-${width}`)

    // A saved chat that holds one: the reply and the list of chats.
    await tab.open(await tab.evaluate("location.pathname + location.search"))
    await tab.until("the saved note", `!!${NOTE} && ${line} === ${JSON.stringify(says)}`)
    const listed: string = await tab.evaluate(`document.querySelector("[data-conversations]").textContent`)
    need(!listed.includes("tool_call"), "the list of chats shows a call")

    await nextSteps(tab, search("late ferry"), "At noon [1].")
    await tab.evaluate(`${TURN_ON}.click()`)
    const asking = `${LAST}.querySelector("[data-web-ask]")`
    await tab.until("the question", `!!${asking}`)
    need(web.searches.length === from, "it searched without asking")
    need((await tab.evaluate(GLOBE)) === "Web search: on", "web search isn't on")
    await tab.evaluate(`${asking}.requestSubmit()`)
    await ended(tab, "At noon")
    need(web.searches.slice(from).join() === "late ferry", `searched for ${web.searches.slice(from)}`)
    need(!(await tab.evaluate(`!!${NOTE}`)), "the new answer still has the note")
    await forget(tab)
    await tab.setScreen(390)
    await keepChats(tab, kept)
  }
})

const several = (width: number): Journey => ({
  name: `several steps fold into one line that opens with a key and stays open at ${width}`,
  run: async ({ tab, checks }) => {
    await tab.setScreen(width)
    const long = Array.from({ length: 300 }, (_, i) => `Word ${i}.`).join(" ")
    await searchingChat(tab, "auto", search("tides trap"), read(1), read(2), search("harbor"), `${long} The end.`)
    await sendMessage(tab, "When is high water?")
    const line = `${GROUP}?.querySelector(".step-line").textContent`
    await tab.until("the group", `(${line}) === "1 failed, searched 2 times, read 1 page"`, 30_000)
    await tab.evaluate(`${GROUP}.focus()`)
    await tab.press("Enter")
    // Enough to scroll away from its end.
    await tab.until("some words", `${LAST}.textContent.includes("Word 120.")`)
    await tab.evaluate(`{
      ${LAST}.querySelector("[data-key=step-0] summary").click();
      const log = document.querySelector("#chat-log");
      log.scrollTop = 0;
      log.dispatchEvent(new Event("scroll"));
      window.places = new Set();
      window.watching = setInterval(() => window.places.add(Math.round(${GROUP}.getBoundingClientRect().top)), 20);
    }`)
    await tab.until("the words to go on", `${LAST}.textContent.includes("Word 220.")`)
    await ended(tab, "The end.")
    await tab.settle()
    need(await tab.evaluate(`${GROUP}.parentElement.open`), "the steps closed by themselves")
    need(await tab.evaluate(`${LAST}.querySelector("[data-key=step-0] details").open`), "a step closed by itself")
    need(await tab.evaluate(`document.activeElement === ${GROUP}`), "the line lost the focus")
    const places: number = await tab.evaluate("clearInterval(window.watching), window.places.size")
    need(places === 1, `the steps were at ${places} places`)
    const steps: ReadonlyArray<string> = await tab.evaluate(STEPS)
    need(
      steps.length === 4 &&
        steps[0] === "Searched the web for “tides trap”" &&
        steps[1] === "Read tides.example" &&
        steps[2]!.startsWith("Couldn’t read hop.example: "),
      `the steps are ${steps.join("|")}`
    )
    const found: string = await tab.evaluate(`${LAST}.querySelector("[data-key=step-0] details a").textContent`)
    need(found === "Tide times for Harbor Point", `the search found ${found}`)
    await checks.noteViolations("the steps of a reply", width)
    await inEachTheme(tab, `steps-open-${width}`)
    await tab.setScreen(width)
    await tab.press("Enter")
    need(!(await tab.evaluate(`${GROUP}.parentElement.open`)), "the steps don't close")
    await inEachTheme(tab, `steps-${width}`)
    await forget(tab)
    await tab.setScreen(390)
  }
})

export const STEP_JOURNEYS: ReadonlyArray<Journey> = [
  written(390),
  written(1280),
  several(390),
  several(1280),
  {
    name: "a step at work says for how long, on one line that keeps its height",
    run: async ({ tab }) => {
      const row = `${LAST}.querySelector("[data-key=group] > summary, [data-key=step-0] .step")`
      const long = "late high water times at the harbor point causeway for walkers this weekend and the next"
      await searchingChat(tab, "auto", search(long), read(1), "Never said.")
      await sendMessage(tab, "When is high water?")
      await tab.until("the page", `(${row}?.textContent ?? "").startsWith("Reading late.example…")`)
      const height: number = await tab.evaluate(`${row}.offsetHeight`)
      await tab.until("the time", `/ s$/.test(${row}.textContent)`)
      need((await tab.evaluate(`${row}.offsetHeight`)) === height, "the line changed its height")
      need(height < 50, `the line is ${height} high`)
      await inEachTheme(tab, "steps-working")
      await tab.evaluate(click("[data-stop]"))
      await tab.until("the reply to stop", `!(${IS_SENDING})`)
      const says: string = await tab.evaluate(`${row}.querySelector(".step-line").textContent`)
      need(says === "Searched the web, 1 stopped", `the line says ${says}`)
      await tab.capture("steps-stopped")
      await forget(tab)
    }
  },
  {
    name: "a picture and speech a model makes have the same rows, and stay while the reply goes on",
    run: async ({ tab, checks }) => {
      const make = (name: string, more: object): readonly [string, object] => [name, more]
      await openNewChat(tab)
      await nextSteps(
        tab,
        make("generate_image", { model: MODELS.image[0], prompt: "a small ferry, fake:slow-image" }),
        make("synthesize_speech", { model: MODELS.tts[0], input: "All aboard" }),
        make("generate_image", { model: "none", prompt: "a ferry" }),
        "There it is."
      )
      await openNewChat(tab)
      await tab.until(
        "the tools",
        `document.querySelector("#chat-input") && performance.getEntriesByType("resource").some((r) => r.name.endsWith("/_localbase/models"))`
      )
      await tab.settle()
      const rows = `[...${LAST}.querySelectorAll("section .step-line")].map((line) => line.textContent)`
      await sendMessage(tab, "Paint a ferry and call it")
      await tab.until("the row", `(${rows})[0] === "Making a picture…"`, 30_000)
      await inEachTheme(tab, "steps-picture-working")
      await tab.until("the picture", `(${rows})[0] === "Made a picture"`, 30_000)
      await tab.evaluate(`window.picture = ${LAST}.querySelector("section img")`)
      await ended(tab, "There it is.")
      const says: ReadonlyArray<string> = await tab.evaluate(rows)
      need(
        says.join("|") === "Made a picture|Made speech|Couldn’t make the picture: The model for it isn’t here.",
        `the rows are ${says.join("|")}`
      )
      need(await tab.evaluate(`window.picture === ${LAST}.querySelector("section img")`), "the picture was drawn anew")
      await tab.evaluate(`${LAST}.querySelector("section summary").click()`)
      need(
        await tab.evaluate(`${LAST}.querySelector("section pre").textContent.startsWith("a small ferry")`),
        "no prompt"
      )
      await checks.noteViolations("a reply with a picture and speech", 390)
      await inEachTheme(tab, "steps-media")
      await tab.captureWhole("steps-media-whole")
      await forget(tab)
    }
  },
  {
    name: "a message that asks for the web while search is off gets the switch, and others don't",
    run: async ({ tab, web, checks }) => {
      await openNewChat(tab)
      await forget(tab)
      await nextSteps(tab, "I can’t look things up.")
      await openNewChat(tab)
      // This chat has search off; the person's way of searching is to be asked first.
      await tab.evaluate(`localStorage.setItem(${SEARCH_KEY}, "ask")`)
      await sendMessage(tab, "How do I search the web well?")
      await ended(tab, "look things up.")
      need(!(await tab.evaluate(`!!${NOTE}`)), "a question about searching got the switch")
      await sendMessage(tab, "Please search the web for tides.")
      await tab.until("the switch", `!!${TURN_ON} && !(${IS_SENDING})`, 30_000)
      await checks.noteViolations("search suggested", 390)
      await inEachTheme(tab, "search-suggested")
      const from = web.searches.length
      await nextSteps(tab, search("tides"), "At 12:40 [1].")
      await tab.evaluate(`${TURN_ON}.click()`)
      const asking = `${LAST}.querySelector("[data-web-ask]")`
      await tab.until("the question", `!!${asking}`)
      need(web.searches.length === from, "it searched without asking")
      await tab.evaluate(`${asking}.requestSubmit()`)
      await ended(tab, "At 12:40")
      need(web.searches.length === from + 1, "it didn't search")
      need((await tab.evaluate(STEPS)).join() === "Searched the web for “tides”", "the step isn't shown")
      await forget(tab)
    }
  },
  {
    name: "a folded failure can be read at 320 with text at twice its size",
    run: async ({ tab }) => {
      await tab.setScreen(320)
      await searchingChat(tab, "auto", search("tides trap"), read(1), read(2), search("harbor"), "The end.")
      await sendMessage(tab, "When is high water?")
      await ended(tab, "The end.")
      await tab.evaluate(`document.documentElement.style.fontSize = "200%"`)
      await tab.settle()
      const line = `${GROUP}.querySelector(".step-line")`
      const says: string = await tab.evaluate(`${line}.textContent`)
      need(says.startsWith("1 failed, "), `the line says ${says}`)
      need(await tab.evaluate(`${line}.scrollWidth <= ${line}.clientWidth + 1`), "the line is cut off")
      need(await tab.evaluate(`!!${GROUP}.querySelector(".text-danger")`), "the line has no sign of the failure")
      await tab.evaluate(`${GROUP}.scrollIntoView({ block: "center" })`)
      await tab.settle()
      await tab.capture("steps-failed-320-large")
      await tab.evaluate(`document.documentElement.style.fontSize = ""`)
      await forget(tab)
      await tab.setScreen(390)
    }
  },
  {
    name: "a saved reply shows as it is while the module that reads it doesn't load, and is read once it does",
    run: async ({ tab }) => {
      const kept = await keepChats(tab, true)
      await openNewChat(tab)
      await forget(tab)
      await nextSteps(tab, `Let me look.\n\n${WRITTEN}`)
      await openNewChat(tab)
      await sendMessage(tab, "Notes please")
      await tab.until("the note", `!!${NOTE} && !(${IS_SENDING})`, 30_000)
      await tab.send("Network.setCacheDisabled", { cacheDisabled: true })
      const stop = await tab.intercept("*chat-reply.js*", () => ({ status: 503, body: {} }))
      await tab.open(await tab.evaluate("location.pathname + location.search"))
      const reply = `(${LAST}?.querySelector(".reply")?.innerText ?? "")`
      await tab.until("the text as it is", `${reply}.includes("Let me look.") && ${reply}.includes("google_search")`)
      await stop()
      await Bun.sleep(3100)
      // Whatever draws the chat again tries again: here a search in the list of chats.
      await tab.evaluate(`{
        const field = document.querySelector("[data-search]");
        field.value = "n";
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }`)
      await tab.until("the note again", `!!${NOTE} && ${reply}.trim() === "Let me look."`)
      await tab.send("Network.setCacheDisabled", { cacheDisabled: false })
      tab.problems.length = 0 // the load that was refused
      await forget(tab)
      await keepChats(tab, kept)
    }
  },
  {
    name: "a fault in reading replies costs no chat: they show as they are, and Chat goes on",
    run: async ({ tab }) => {
      const kept = await keepChats(tab, true)
      await openNewChat(tab)
      await forget(tab)
      await nextSteps(tab, `Let me look.\n\n${WRITTEN}`)
      await openNewChat(tab)
      await sendMessage(tab, "Harbor notes please")
      await tab.until("the note", `!!${NOTE} && !(${IS_SENDING})`, 30_000)
      // From the next load on, whatever looks for how a call starts or ends throws.
      const { identifier } = await tab.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `{
          const exec = RegExp.prototype.exec;
          RegExp.prototype.exec = function (text) {
            if (this.sticky && this.source.includes("tool_call")) {
              window.faults = (window.faults ?? 0) + 1;
              throw new Error("a fault for a test");
            }
            return exec.call(this, text);
          };
        }`
      })
      await tab.open(await tab.evaluate("location.pathname + location.search"))
      const reply = `(${LAST}?.querySelector(".reply")?.innerText ?? "")`
      await tab.until("the text as it is", `${reply}.includes("Let me look.") && ${reply}.includes("google_search")`)
      need((await tab.evaluate("window.faults")) > 0, "nothing threw")
      const listed: string = await tab.evaluate(`document.querySelector("[data-conversations]").textContent`)
      need(listed.includes("Harbor notes"), "the chat isn't listed")
      // The chat goes on, and its history is sent.
      await nextSteps(tab, `Second try.\n\n${WRITTEN}`)
      await sendMessage(tab, "And now?")
      await tab.until("the next reply", `${reply}.includes("Second try.") && !(${IS_SENDING})`, 30_000)
      need(await tab.evaluate(`${reply}.includes("google_search")`), "the next reply lost its text")
      await tab.capture("matcher-fault")
      await tab.send("Page.removeScriptToEvaluateOnNewDocument", { identifier })
      tab.problems.length = 0 // what it warned of
      await tab.open(await tab.evaluate("location.pathname + location.search"))
      await tab.until("the note again", `!!${NOTE}`)
      await forget(tab)
      await keepChats(tab, kept)
    }
  }
]
