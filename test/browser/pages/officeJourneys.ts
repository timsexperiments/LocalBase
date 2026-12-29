// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Word, Excel and PowerPoint files in Chat and Search: read in the page's worker, without a library. */
import {
  docx,
  hostileOffices,
  item,
  oldContainer,
  paragraph,
  pptx,
  shape,
  sharedStringsXlsx,
  slowXlsx,
  sparseXlsx,
  wordTable,
  xlsx
} from "../offices.ts"
import { textPdf } from "../pdfs.ts"
import { click, fill, type Journey, need, openNewChat } from "./journey.ts"
import { ATTACHED, attached, boxHas, chooser, ERRORS, give, NOTE, sendAndSee, WATCH_FOR_WAITS } from "./pdfJourneys.ts"

const letter = () =>
  docx(
    `${paragraph("Harbour rules", `<w:pStyle w:val="H1"/>`)}${item("Open the gate")}${item("Count the boats")}${wordTable(
      [
        ["Boat", "Length"],
        ["Osprey", "12 m"]
      ]
    )}`,
    { header: "Harbour Trust" }
  )
const book = () =>
  xlsx([
    {
      name: "Boats",
      data: [
        ["Boat", "Length"],
        ["Osprey", 12.5]
      ]
    },
    { name: "Ferries", state: "hidden", data: [["The quokka came by ferry."]] }
  ])
const deck = () =>
  pptx([
    { shapes: shape("Welcome", "title") },
    { shapes: `${shape("Harbour plan", "title")}${shape("Bring boots\nBring rope", "")}`, notes: "Say hello first." }
  ])

const CHAT = { path: "/app/chat?new=1", input: "[data-attach-input]", errors: ERRORS }
const SEARCH = {
  path: "/app/studio/search",
  input: "[data-text-file]",
  errors: `document.querySelector("[data-search-error]").textContent`
}

export const OFFICE_JOURNEYS: ReadonlyArray<Journey> = [
  {
    name: "Word, Excel and PowerPoint files picked, pasted or dropped in Chat are read in the page",
    run: async ({ tab, dir, gateway }) => {
      const requests = await tab.recordRequests()
      await openNewChat(tab)
      const earlier = tab.problems.length // from other journeys' pages, in the same tab
      const readers = () => requests.filter((url) => /\/js\/(document-)?office/.test(url))
      need(readers().length === 0, "the readers were fetched before a file was chosen")

      await chooser(tab, dir, CHAT.input)("rules.docx", letter())
      await tab.until("the picked document", attached("rules.docx"))
      need(!requests.some((url) => /pdfjs/.test(url)), "pdf.js was fetched for a Word document")
      await tab.evaluate(give("paste", "boats.xlsx", book(), ""))
      await tab.until("the pasted workbook", attached("boats.xlsx"))
      const hidden = "Sheet “Ferries” of boats.xlsx is hidden, and was read too."
      await tab.until("that a sheet is hidden", `${ERRORS}.includes(${JSON.stringify(hidden)})`)
      await tab.evaluate(give("drop", "plan.pptx", deck(), ""))
      await tab.until("the dropped presentation", attached("plan.pptx"))
      await tab.capture("chat-office")

      const sent = await sendAndSee(tab)
      for (const text of [
        "# Harbour rules\n\n1. Open the gate\n2. Count the boats\n\n| Boat | Length |\n| --- | --- |\n| Osprey | 12 m |\n\nHeaders and footers:\nHarbour Trust",
        "[Sheet “Boats”]\n\n| | A | B |\n| --- | --- | --- |\n| 1 | Boat | Length |\n| 2 | Osprey | 12.5 |\n\n[Sheet “Ferries” (hidden)]",
        "[Slide 1]\n\n# Welcome\n\n[Slide 2]\n\n# Harbour plan\n\n- Bring boots\n- Bring rope\n\nSpeaker notes:\nSay hello first."
      ])
        need(sent.includes(text), `the model was sent ${JSON.stringify(sent)}, without ${JSON.stringify(text)}`)
      const away = requests.filter((url) => !url.startsWith(gateway.base) && !/^(data|blob|about):/.test(url))
      need(away.length === 0, `requests left this address: ${away.join(" ")}`)
      const refused = tab.problems.slice(earlier).filter((problem) => /Content Security Policy/.test(problem))
      need(refused.length === 0, `the page's policy was broken: ${refused.join(" ")}`)
    }
  },
  {
    name: "Chat says what is wrong with an Office file",
    run: async ({ tab, dir }) => {
      await openNewChat(tab)
      const choose = chooser(tab, dir, CHAT.input)
      const long = Array.from({ length: 9000 }, (_, i) => [`Boat ${i}`, i])
      for (const [name, bytes, says] of [
        ["locked.xlsx", oldContainer("EncryptedPackage"), "locked.xlsx is protected by a password"],
        ["letter.doc", oldContainer("WordDocument"), "letter.doc is in Word’s old format"],
        ["broken.pptx", deck().subarray(0, 300), "broken.pptx can’t be read. It’s damaged"],
        ["wrong.docx", textPdf(["Words"]), "wrong.docx is really a PDF"],
        ["pictures.docx", docx("<w:p><w:r><w:drawing/></w:r></w:p>"), "pictures.docx has no text"],
        ["long.xlsx", xlsx([{ name: "All", data: long }]), "sheet “All” up to row "]
      ] as const) {
        await choose(name, bytes)
        await tab.until(`why ${name} was refused`, `${ERRORS}.includes(${JSON.stringify(says)})`)
        need((await tab.evaluate(ATTACHED)).length === 0, `${name} was attached`)
      }
      await tab.capture("chat-office-refused")
    }
  },
  {
    name: "Search reads Office files and says which sheet or slide a passage is on",
    run: async ({ tab, dir }) => {
      await tab.open(SEARCH.path)
      const choose = chooser(tab, dir, SEARCH.input)
      const first = async (question: string, chip: string) => {
        await tab.until(
          `the text to be read as ${chip}`,
          `document.querySelector("[data-text-chip]").textContent === "Text · ${chip}" && document.querySelector("[data-reading]").hidden`
        )
        await tab.evaluate(
          `${fill("#lab-prompt", question)}; document.querySelector("[data-search-form]").requestSubmit()`
        )
        return (await tab.until(
          "the results",
          `document.querySelector("[data-results]:not([hidden]) li")?.textContent`
        )) as string
      }
      for (const [name, bytes, chip, question, where] of [
        ["boats.xlsx", book(), "2 passages", "quokka ferry", "Passage 2 · boats.xlsx · Sheet “Ferries”"],
        ["plan.pptx", deck(), "4 passages", "boots rope", "plan.pptx · Slide 2"],
        [
          "note.docx",
          docx("Tomatoes need sun.\nThe quokka came to the gate."),
          "2 passages",
          "quokka gate",
          "Passage 2 · note.docx"
        ]
      ] as const) {
        await choose(name, bytes)
        const result = await first(question, chip)
        need(result.includes(where), `the first result for ${name} is ${result}`)
        if (name === "boats.xlsx") {
          const row = `[...document.querySelector("[data-results] li tr:last-child").cells].map((cell) => cell.textContent).join()`
          need((await tab.evaluate(row)) === "1,The quokka came by ferry.", "the passage isn't drawn as a table")
        }
        await tab.capture(`search-${name}`)
      }
    }
  },
  {
    name: "a small Office file made to use up time or memory is refused or read, and the page goes on answering",
    run: async ({ tab, dir }) => {
      const hostile = {
        ...(await hostileOffices()),
        "sparse.xlsx": sparseXlsx(),
        "million.xlsx": await sharedStringsXlsx()
      }
      for (const { path, input, errors } of [CHAT, SEARCH]) {
        await tab.open(path)
        await tab.until("the page", `!!document.querySelector("${input}")`)
        await tab.evaluate(WATCH_FOR_WAITS)
        const choose = chooser(tab, dir, input)
        for (const [name, bytes] of Object.entries(hostile)) {
          await choose(name, bytes)
          const holds = { "sparse.xlsx": "the far corner", "million.xlsx": "the last string" }[name]
          if (holds !== undefined) await tab.until(name, path === CHAT.path ? attached(name) : boxHas(holds))
          else
            await tab.until(
              `why ${name} was refused`,
              `["has too much text", "unpacks to far more", "is put together in a way", "has no text"].some((why) => ${errors}.includes("${name} " + why))`,
              30_000
            )
        }
        const waited = (await tab.evaluate("longestWait")) as number
        need(waited < 1000, `${path} stood still for ${Math.round(waited)} ms`)
      }
    }
  },
  {
    name: "Cancel stops an Office file while it is being read, in Chat and in Search",
    run: async ({ tab, dir }) => {
      const busy = await slowXlsx()
      const over = {
        [CHAT.path]: `${NOTE} === "" && !document.querySelector("[data-attach]").disabled && ${ATTACHED}.length === 0 && ${ERRORS} === ""`,
        [SEARCH.path]: `document.querySelector("[data-reading]").hidden && document.querySelector("[data-text-box]").value === "" && document.querySelector("[data-search-error]").hidden`
      }
      for (const { path, input, says, cancel } of [
        { ...CHAT, says: NOTE, cancel: "[data-composer-note] button" },
        { ...SEARCH, says: `document.querySelector("[data-reading]").textContent`, cancel: "[data-cancel]" }
      ]) {
        await tab.open(path)
        await tab.until("the page", `!!document.querySelector("${input}")`)
        await chooser(tab, dir, input)("busy.xlsx", busy)
        await tab.until("how far it is", `/Reading busy.xlsx.*sheet 1 of 1/s.test(${says})`)
        await tab.capture(`office-reading-${path}`)
        await tab.evaluate(click(cancel))
        await tab.until("the reading to end", over[path]!)
        await Bun.sleep(500)
        need(await tab.evaluate(over[path]!), "a cancelled file came back")
      }
    }
  }
]
