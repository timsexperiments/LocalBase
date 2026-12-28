// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Search in Studio, with every embeddings request passed on, held or answered by the journey. */
import { join } from "node:path"
import { click, fill, type Journey, need, RUN_COUNT, type Setting } from "./journey.ts"
import type { Answer, Tab } from "./tab.ts"

interface Embedding {
  readonly model: string
  readonly input: ReadonlyArray<string>
}

type Rule = (request: Embedding) => Promise<Answer> | Answer

const passOn: Rule = () => undefined
const refuse = (status: number, code: string, message = code): Answer => ({
  status,
  headers: { "retry-after": "1" },
  body: { error: { message, code, type: "error" } }
})

const passages = (count: number, zebra = -1) =>
  Array.from({ length: count }, (_, i) => (i === zebra ? "Zebra stripes." : `Note ${i + 1} talks about item${i + 1}.`))

const shown = (selector: string) => `document.querySelector("${selector}:not([hidden])")`
const RESULTS = `[...(${shown("[data-results]")}?.querySelectorAll("[id^=search-where]") ?? [])].map((e) => e.textContent)`
const IS_READING = `!!${shown("[data-reading]")}`

export const paste = async (tab: Tab, text: string) => {
  await tab.evaluate(`document.querySelector("[data-text-chip]").closest("button").click()`)
  await tab.until("the text box", `document.querySelector("#search-text").open`)
  await tab.evaluate(`${fill("[data-text-box]", text)}; ${click("#search-text [data-close-sheet]")}`)
}
const chipSays = (count: string) =>
  `document.querySelector("[data-text-chip]").textContent === "Text · ${count}" && !(${IS_READING})`
export const ask = async (tab: Tab, question: string) => {
  await tab.evaluate(`${fill("#lab-prompt", question)}; document.querySelector("[data-search-form]").requestSubmit()`)
  return tab.until("the results", `(${RESULTS}).length > 0 && ${RESULTS}`)
}

/** Opens Search and records what it asks the gateway for. The rule can be changed as the journey goes. */
const searching = async (
  { tab }: Setting,
  run: (search: { readonly sent: Array<Embedding>; rule: Rule; most: number }) => Promise<void>
) => {
  const search = { sent: [] as Array<Embedding>, rule: passOn, most: 0 }
  let waiting = 0
  await tab.open("/app/studio/search")
  const stop = await tab.intercept("*/app/api/v1/embeddings*", async (body) => {
    const request = JSON.parse(body) as Embedding
    search.sent.push(request)
    search.most = Math.max(search.most, ++waiting)
    try {
      return await search.rule(request)
    } finally {
      waiting--
    }
  })
  try {
    await run(search)
  } finally {
    await stop()
  }
}

const sizes = (sent: ReadonlyArray<Embedding>) => sent.map(({ input }) => input.length).join()

export const SEARCH_JOURNEYS: ReadonlyArray<Journey> = [
  {
    name: "Search reads text in batches, one at a time, and puts the closest passage first",
    run: (setting) =>
      searching(setting, async (search) => {
        const { tab } = setting
        search.rule = async () => void (await Bun.sleep(100))
        await paste(tab, passages(70, 40).join("\n\n"))
        await tab.until("the text to be read", chipSays("70 passages"))
        need(sizes(search.sent) === "32,32,6", `it sent batches of ${sizes(search.sent)}`)
        need(search.most === 1, `it sent ${search.most} requests at once`)
        const results = await ask(tab, "zebra stripes")
        need(results.length === 5 && results[0] === "Passage 41", `results: ${results}`)
        need(
          (await tab.evaluate(RUN_COUNT.replace("b.data", `b.data.filter((r) => /embedding/i.test(r.target))`))) === 0,
          "a search became a run"
        )

        const read = search.sent.length
        await tab.evaluate(`document.querySelectorAll("[data-search-form] input[name=model]")[1].click()`)
        await tab.until("the same question, asked of the other model", `(${RESULTS})[0] === "Passage 41"`)
        need(sizes(search.sent.slice(read)) === "32,32,6,1", "another model did not read the text again")
      })
  },
  {
    name: "Search waits when the computer is busy, and Try again sends only what is left",
    run: (setting) =>
      searching(setting, async (search) => {
        const { tab } = setting
        const text = passages(70)
        const answers: Array<Answer> = [undefined, refuse(429, "inference_queue_full")]
        search.rule = () => answers.shift()
        await paste(tab, text.join("\n\n"))
        await tab.until("the text to be read", chipSays("70 passages"))
        const retried = search.sent.map(({ input }) => text.indexOf(input[0]!))
        need(retried.join() === "0,32,32,64", `batches started at ${retried}`)

        search.sent.length = 0
        search.rule = ({ input }) => (input[0] === text[32] ? refuse(503, "insufficient_memory") : undefined)
        await tab.evaluate(fill("[data-text-box]", ""))
        await paste(tab, `${text.slice(0, 40).join("\n\n")}`)
        const stopped = `/Still busy/.test(${shown("[data-search-error]")}?.textContent)`
        await tab.until("it to give up", stopped, 20_000)
        search.sent.length = 0
        search.rule = passOn
        await tab.evaluate(click("[data-try-again]"))
        await tab.until("the text to be read", chipSays("40 passages"))
        need(sizes(search.sent) === "8", `Try again sent batches of ${sizes(search.sent)}`)
      })
  },
  {
    name: "Search explains each refusal and keeps the text",
    run: (setting) =>
      searching(setting, async (search) => {
        const { tab } = setting
        for (const [status, code, says] of [
          [502, "backend_error", "The model stopped answering."],
          [404, "model_not_found", "That model isn't selected any more. Choose another."],
          [409, "model_install_consent_required", "That model isn't installed yet."],
          [409, "backend_unavailable", "This computer can't run it."],
          [422, "model_too_large", "That model doesn't fit on this computer. Choose another."],
          [403, "forbidden", "Your access does not include search."],
          [401, "unauthorized", "Your session ended. Reload the page to sign in again."]
        ] as const) {
          search.rule = () => refuse(status, code, "This computer can't run it.")
          await paste(tab, `Text for ${code}`)
          await tab.until(
            `"${says}"`,
            `${shown("[data-search-error]")}?.querySelector("[data-error-text]").textContent === ${JSON.stringify(says)}`
          )
          need(await tab.evaluate(`document.querySelector("[data-text-box]").value !== ""`), `${code} lost the text`)
        }
      })
  },
  {
    name: "Search can be cancelled while it reads, and asking goes on from there",
    run: (setting) =>
      searching(setting, async (search) => {
        const { tab } = setting
        const text = passages(70, 10)
        let release = () => {}
        const held = new Promise<undefined>((done) => (release = () => done(undefined)))
        search.rule = ({ input }) => (input[0] === text[32] ? held : undefined)
        await paste(tab, text.join("\n\n"))
        await tab.until(
          "the first batch",
          `document.querySelector("[data-reading-count]").textContent.includes("32 of 70")`
        )
        await tab.evaluate(click("[data-cancel]"))
        await tab.until("the reading to stop", `!(${IS_READING})`)
        search.rule = passOn
        search.sent.length = 0
        release()
        const results = await ask(tab, "zebra stripes")
        need(results[0] === "Passage 11", `results: ${results}`)
        need(sizes(search.sent) === "32,6,1", `after Cancel it sent batches of ${sizes(search.sent)}`)
      })
  },
  {
    name: "Search skips a passage too long for the model, and says so",
    run: (setting) =>
      searching(setting, async () => {
        const { tab } = setting
        await paste(tab, ["Apples are red.", "Pears are green.", "fake:batch", "Limes are sour."].join("\n\n"))
        await tab.until("the text to be read", chipSays("4 passages"))
        const note = await tab.evaluate(`${shown("[data-search-notes]")}?.textContent`)
        need(/1 passage was too long to read/.test(note), `its note: ${note}`)
        const results = await ask(tab, "green pears")
        need(results.length === 3 && results[0] === "Passage 2", `results: ${results}`)
      })
  },
  {
    name: "Search reads a file in the page, keeps nothing of it, and refuses what is not text",
    run: (setting) =>
      searching(setting, async () => {
        const { tab, dir } = setting
        const notes = join(dir, "notes.md")
        await Bun.write(notes, "# Garden\n\nTomatoes need sun.\n\nThe quokka came to the gate.\n")
        await tab.chooseFile("[data-text-file]", notes)
        await tab.until("the file to be read", chipSays("3 passages"))
        const results = await ask(tab, "quokka gate")
        need(results[0] === "Passage 3 · notes.md", `results: ${results}`)

        await tab.evaluate(click("[data-show-passage]"))
        const source = `document.querySelector("#search-source[open] mark")?.textContent === "The quokka came to the gate."
          && document.querySelector("#search-source-title").textContent === "notes.md"
          && document.querySelector("[data-source-text]").textContent.startsWith("# Garden")`
        await tab.until("the passage in its file", source)
        await tab.evaluate(click("#search-source [data-close-sheet]"))

        const picture = join(dir, "picture.txt")
        await Bun.write(picture, new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x10]))
        await tab.chooseFile("[data-text-file]", picture)
        await tab.until("the refusal", `/UTF-8 text/.test(${shown("[data-search-error]")}?.textContent)`)

        const stored = `(async () => {
          const values = [localStorage, sessionStorage].flatMap((s) => Object.values({ ...s }));
          return JSON.stringify([values, await indexedDB.databases(), await caches.keys(), document.cookie]);
        })()`
        need(!(await tab.evaluate(stored)).includes("quokka"), "the browser kept the text")
        await tab.open("/app/models")
        await tab.evaluate("history.back()")
        await tab.until(
          "Search again",
          `location.pathname === "/app/studio/search" && !!document.querySelector("[data-text-chip]")`
        )
        await tab.settle()
        const gone = `document.querySelector("[data-text-box]").value === "" && !document.body.innerHTML.includes("quokka")`
        await tab.until("the text to be forgotten", gone)
      })
  }
]
