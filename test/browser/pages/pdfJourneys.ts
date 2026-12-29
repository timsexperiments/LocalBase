// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** PDFs in Chat and Search: read in the page by pdf.js, which is fetched when one is chosen. */
import { join } from "node:path"
import {
  blankFormPdf,
  bookPdf,
  busyFormPdf,
  damagedPdf,
  dotsPdf,
  hostilePdfs,
  JAPANESE,
  picturePdf,
  picturesPdf,
  scanPdf,
  shiftJisPdf,
  textPdf,
  tickedPdf,
  unicodePdf,
  unsurePdf
} from "../pdfs.ts"
import { SEEING } from "../gateway.ts"
import { click, fill, IS_SENDING, type Journey, need, openNewChat, replyIncludes, sendMessage } from "./journey.ts"
import type { Tab } from "./tab.ts"

export const NOTE = `document.querySelector("[data-composer-note]").textContent`
export const ERRORS = `document.querySelector("[data-error-box]").textContent`
export const ATTACHED = `[...document.querySelectorAll("[data-attachments] li")].map((li) => li.textContent)`
const PASSWORD = "#document-password"
/** Everything of pdf.js, and nothing else, is in files of this name. */
const PDFJS = /\/vendor\/pdfjs-/

export const attached = (name: string) => `${ATTACHED}.some((text) => text.includes(${JSON.stringify(name)}))`

export const chooser = (tab: Tab, dir: string, input: string) => async (name: string, bytes: Uint8Array) => {
  const path = join(dir, name)
  await Bun.write(path, bytes)
  await tab.chooseFile(input, path)
}

/** Keeps the longest time the page stood still in longestWait, in milliseconds. */
export const WATCH_FOR_WAITS = `(() => {
  let last = performance.now()
  globalThis.longestWait = 0
  setInterval(() => {
    const now = performance.now()
    longestWait = Math.max(longestWait, now - last)
    last = now
  }, 10)
})()`

/** Pastes or drops a file made of these bytes. */
export const give = (kind: "paste" | "drop", name: string, bytes: Uint8Array, type = "application/pdf") => `(() => {
  const data = new DataTransfer();
  data.items.add(new File([Uint8Array.from(atob("${Buffer.from(bytes).toString("base64")}"), (c) => c.charCodeAt(0))], "${name}", { type: "${type}" }));
  const init = { bubbles: true, cancelable: true };
  if ("${kind}" === "paste") document.querySelector("#chat-input").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, ...init }));
  else document.querySelector("#chat-log").dispatchEvent(new DragEvent("drop", { dataTransfer: data, ...init }));
})()`

/** Sends a message and gives what the model was sent, as text. */
export const sendAndSee = async (tab: Tab) => {
  let sent = ""
  const stop = await tab.intercept("*/_localbase/runs/v1/chat/completions", (body) => {
    sent = body
    return undefined
  })
  try {
    await sendMessage(tab, "What do they say?")
    // The fake backend answers a message with a file in words of its own.
    await tab.until("the reply", `(${replyIncludes("hello from")}) && !(${IS_SENDING})`, 30_000)
  } finally {
    await stop()
  }
  const { messages } = (JSON.parse(sent).body ?? JSON.parse(sent)) as {
    messages: Array<{ role: string; content: any }>
  }
  const parts = messages.findLast(({ role }) => role === "user")!.content as Array<{ text: string }>
  return parts.map(({ text }) => text).join("\n")
}

export const boxHas = (text: string) => `document.querySelector("[data-text-box]").value.includes("${text}")`
const IS_SPLIT = `/ passages?$/.test(document.querySelector("[data-text-chip]").textContent)`

export const PDF_JOURNEYS: ReadonlyArray<Journey> = [
  {
    name: "a PDF picked, dropped or pasted in Chat is read in the page, and only then is pdf.js fetched",
    run: async ({ tab, dir, gateway }) => {
      const requests = await tab.recordRequests()
      await openNewChat(tab)
      const earlier = tab.problems.length // from other journeys' pages, in the same tab
      const choose = chooser(tab, dir, "[data-attach-input]")
      await choose("notes.txt", new TextEncoder().encode("plain words"))
      await tab.until("the text file", attached("notes.txt"))
      need(!requests.some((url) => PDFJS.test(url)), "pdf.js was fetched before a PDF was chosen")

      await choose(
        "tides.pdf",
        textPdf(["Low tide is at noon.\nBring boots.", "The ferry (red) leaves at four."], { compress: true })
      )
      await tab.until("the picked PDF", attached("tides.pdf"))
      const fetched = requests.filter((url) => PDFJS.test(url))
      need(fetched.length === 2, `pdf.js took ${fetched.length} requests: ${fetched.join(" ")}`)

      await tab.evaluate(give("paste", "greetings.pdf", unicodePdf("Привет, κόσμε, 你好")))
      await tab.until("the pasted PDF", attached("greetings.pdf"))
      // Any request to this address would fail, and be recorded.
      await tab.evaluate(give("drop", "form.pdf", busyFormPdf("https://elsewhere.invalid")))
      await tab.until("the dropped PDF", attached("form.pdf"))
      await tab.capture("chat-pdfs")

      const sent = await sendAndSee(tab)
      for (const text of [
        "[Page 1]\n\nLow tide is at noon.\nBring boots.\n\n[Page 2]\n\nThe ferry (red) leaves at four.",
        "Привет, κόσμε, 你好",
        "Application form\n\nFamily name: Okonkwo"
      ])
        need(sent.includes(text), `the model was sent ${JSON.stringify(sent)}, without ${JSON.stringify(text)}`)
      need(!(await tab.evaluate("!!globalThis.pdfRan")), "a script in a PDF ran")
      const away = requests.filter((url) => !url.startsWith(gateway.base) && !/^(data|blob|about):/.test(url))
      need(away.length === 0, `requests left this address: ${away.join(" ")}`)
      const refused = tab.problems.slice(earlier).filter((problem) => /Content Security Policy/.test(problem))
      need(refused.length === 0, `the page's policy was broken: ${refused.join(" ")}`)
    }
  },
  {
    name: "Chat says what is wrong with a PDF, and what is missing from one it can read",
    run: async ({ tab, dir }) => {
      await openNewChat(tab)
      const choose = chooser(tab, dir, "[data-attach-input]")
      const page = Array.from(
        { length: 50 },
        () => "Sixty letters or so of a report that goes on and on for ever."
      ).join("\n")
      for (const [name, bytes, says] of [
        [
          "scan.pdf",
          textPdf([null, null]),
          "scan.pdf is a scan, which is pictures of pages. Qwen3.5 4B can’t see pictures. To have them read, choose Qwen3.6"
        ],
        ["broken.pdf", damagedPdf(), "broken.pdf can’t be read"],
        ["empty.pdf", new Uint8Array(), "empty.pdf can’t be read"],
        ["long.pdf", textPdf(Array.from({ length: 60 }, () => page)), "pages of 60 would fill that"]
      ] as const) {
        await choose(name, bytes)
        await tab.until(`why ${name} was refused`, `${ERRORS}.includes(${JSON.stringify(says)})`)
        need((await tab.evaluate(ATTACHED)).length === 0, `${name} was attached`)
      }
      await tab.capture("chat-pdf-refused")

      await choose("partly.pdf", textPdf(["Words", null, null, "More words", null]))
      await tab.until("the PDF", attached("partly.pdf"))
      const note =
        "Pages 2–3 and 5 of partly.pdf are scans, and the words in the pictures weren’t read. Qwen3.5 4B can’t see pictures."
      await tab.until("which pages had none", `${ERRORS}.includes(${JSON.stringify(note)})`)
      await tab.capture("chat-pdf-partly")

      await choose("ticked.pdf", tickedPdf())
      await tab.until("the form", attached("ticked.pdf"))
      const boxes = "ticked.pdf has ticked boxes on page 1"
      await tab.until("that it has ticked boxes", `${ERRORS}.includes(${JSON.stringify(boxes)})`)
      await choose("blank.pdf", blankFormPdf())
      await tab.until("the blank form", attached("blank.pdf"))
      need(!(await tab.evaluate(`${ERRORS}.includes("may be missing")`)), "a blank form was said to miss a value")

      await choose("unsure.pdf", unsurePdf())
      await tab.until("that a value may be missing", `${ERRORS}.includes("typed into it may be missing")`)
      need((await sendAndSee(tab)).includes("Membership\n\nnotes: First line\nSecond line"), "typed lines ran together")
    }
  },
  {
    name: "a model that sees reads the scanned pages of a PDF, what it read is marked, and Cancel stops it",
    run: async ({ tab, dir }) => {
      const requests = await tab.recordRequests()
      await tab.open(`/app/chat?new=1&model=${SEEING}`)
      await tab.until("the page", `!!document.querySelector("[data-attach-input]")`)
      const choose = chooser(tab, dir, "[data-attach-input]")
      const asked: Array<string> = []
      let answer: () => Promise<undefined> = async () => undefined
      const stop = await tab.intercept("*/v1/chat/completions", (body) => {
        asked.push(body)
        return answer()
      })

      let release = () => {}
      const held = new Promise<undefined>((done) => (release = () => done(undefined)))
      answer = () => held
      await choose("minutes.pdf", scanPdf())
      await tab.until("how far it is", `/Reading minutes.pdf.*page 2 of 3/s.test(${NOTE})`)
      for (let i = 0; i < 100 && asked.length === 0; i++) await Bun.sleep(100)
      need(asked.length === 1, `the model was asked ${asked.length} times`)
      await tab.capture("chat-scan-reading")
      await tab.evaluate(click("[data-composer-note] button"))
      await tab.until("the reading to end", `${NOTE} === ""`)
      release()
      await Bun.sleep(300)
      need(await tab.evaluate(`${ATTACHED}.length === 0 && ${ERRORS} === ""`), "a cancelled scan came back")

      answer = async () => undefined
      await choose("minutes.pdf", scanPdf())
      await tab.until("the scan", attached("minutes.pdfread from a scan"), 30_000)
      const note = "Pages 2–3 of minutes.pdf are scans, read by Qwen3.6"
      await tab.until("that a model read it", `${ERRORS}.includes(${JSON.stringify(note)})`)
      await tab.capture("chat-scan-read")
      await stop()
      need(asked.length === 3, `the model was asked ${asked.length} times`)
      need(
        asked.every((body) => body.includes("data:image/jpeg;base64,/9j/")),
        "the model was not sent a picture"
      )
      need(
        requests.some((url) => /\/vendor\/pdfjs-[\d.]+\/jbig2/.test(url)),
        "the scans were not unpacked"
      )

      const sent = await sendAndSee(tab)
      const mark = ": a scan, read by a model that can get words and numbers wrong]"
      const read = "hello from Qwen3.6-35B-A3B-UD-IQ4_NL_XL.gguf (max_tokens=2000)"
      for (const text of [
        "[Page 1]\n\nThe minutes of the meeting.",
        `[Page 2${mark}\n\n${read}`,
        `[Page 3${mark}\n\nReceived 4 May\n\n${read}`
      ])
        need(sent.includes(text), `the model was sent ${JSON.stringify(sent)}, without ${JSON.stringify(text)}`)
    }
  },
  {
    name: "a page with a picture that wasn't read is told of, however little or much text it has",
    run: async ({ tab, dir }) => {
      await tab.open(`/app/chat?new=1&model=${SEEING}`)
      await tab.until("the page", `!!document.querySelector("[data-attach-input]")`)
      await tab.setScreen(320)
      await chooser(
        tab,
        dir,
        "[data-attach-input]"
      )("a rather long name of a file from the county court.pdf", picturesPdf())
      await tab.until("the file", `${ATTACHED}.length === 1`, 60_000)
      const said = (await tab.evaluate(ERRORS)) as string
      need(said.includes("Pages 2–5 of") && said.includes("are scans, read by"), `it said ${said}`)
      need(said.includes("Pages 6–8 of") && said.includes("also hold pictures."), `it said ${said}`)
      need(!/Pages? (1|9|10)\b/.test(said), `it said ${said}`)
      const mark = `[...document.querySelectorAll("[data-attachments] li span")].find((s) => /^read from a scan/.test(s.textContent))`
      need(
        await tab.evaluate(`(() => {
          const { left, right, width } = ${mark}.getBoundingClientRect();
          return width > 0 && left >= 0 && right <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
        })()`),
        "the mark of a scan isn't in sight at 320 pixels"
      )
      await tab.capture("chat-scan-narrow")
      await tab.setScreen(390)
    }
  },
  {
    name: "a small PDF that swells to gigabytes is refused, and the page goes on answering",
    run: async ({ tab, dir }) => {
      const hostile = hostilePdfs()
      for (const { path, input, errors } of [
        { path: "/app/chat?new=1", input: "[data-attach-input]", errors: ERRORS },
        {
          path: "/app/studio/search",
          input: "[data-text-file]",
          errors: `document.querySelector("[data-search-error]").textContent`
        }
      ]) {
        await tab.open(path)
        await tab.until("the page", `!!document.querySelector("${input}")`)
        await tab.evaluate(WATCH_FOR_WAITS)
        const choose = chooser(tab, dir, input)
        for (const [name, bytes] of Object.entries(hostile)) {
          await choose(name, bytes)
          await tab.until(
            `why ${name} was refused`,
            `["has too much text", "unpacks to far more"].some((why) => ${errors}.includes("${name} " + why))`
          )
        }
        await choose("picture.pdf", picturePdf())
        await tab.until(
          "the text beside a large picture",
          path.includes("chat") ? attached("picture.pdf") : boxHas("Beside the picture")
        )
        if (path.includes("search")) {
          await choose("book.pdf", bookPdf())
          await tab.until("a book that unpacks one stream on every page", boxHas("Leaf 200"))
          await choose("dots.pdf", dotsPdf())
          await tab.until("a long run of dots to be split", `${boxHas("....")} && ${IS_SPLIT}`)
        }
        const waited = (await tab.evaluate("longestWait")) as number
        need(waited < 1000, `${path} stood still for ${Math.round(waited)} ms`)
      }
    }
  },
  {
    name: "what happens in Chat while a PDF is read leaves its progress and Cancel, or says what became of it",
    run: async ({ tab, dir }) => {
      await openNewChat(tab)
      const choose = chooser(tab, dir, "[data-attach-input]")
      await choose("notes.txt", new TextEncoder().encode("plain words"))
      await tab.until("the text file", attached("notes.txt"))
      let release = () => {}
      const held = new Promise<undefined>((done) => (release = () => done(undefined)))
      const stop = await tab.intercept("*/vendor/pdfjs-cmaps*", () => held)
      const progress = `/Reading held.pdf.*page 1 of 1/s.test(${NOTE}) && !!document.querySelector("[data-composer-note] button")`

      await choose("held.pdf", shiftJisPdf())
      await tab.until("how far it is", progress)
      await tab.evaluate(click("[data-attachments] li button"))
      await tab.until("the text file to go", `${ATTACHED}.length === 0`)
      need(await tab.evaluate(progress), "removing a file took the progress away")
      await tab.evaluate(click("[data-new-chat]"))
      await Bun.sleep(300)
      need(await tab.evaluate(progress), "New chat took the progress away")

      await tab.evaluate(give("drop", "second.pdf", textPdf(["Second"])))
      await tab.until("a word about the second file", `${ERRORS}.includes("these weren’t added")`)
      release()
      await tab.until("the first PDF", attached("held.pdf"))
      need((await tab.evaluate(ATTACHED)).length === 1, "the second PDF was added")
      need(await tab.evaluate(`${ERRORS}.includes("these weren’t added")`), "the word about it went too soon")
      await stop()

      await sendAndSee(tab)
      const never = await tab.intercept("*/js/document-pdf-worker*", () => new Promise<undefined>(() => {}))
      await choose("late.pdf", textPdf(["Late"]))
      await tab.until("the reading to start", `${NOTE}.includes("Reading late.pdf")`)
      await tab.evaluate(click("[data-new-chat]"))
      await tab.until("why it stopped", `${ERRORS}.includes("File reading was canceled")`)
      need(await tab.evaluate(`${NOTE} === ""`), "the progress stayed")
      await never()
    }
  },
  {
    name: "a protected PDF opens with its password, which isn't kept",
    run: async ({ tab, dir, checks }) => {
      await openNewChat(tab)
      const choose = chooser(tab, dir, "[data-attach-input]")
      const secret = textPdf(["The key is under the mat."], { password: "tr0mbone" })
      const type = async (password: string) => {
        await tab.until("the question", `document.querySelector("dialog[open] ${PASSWORD}")?.value === ""`)
        await tab.evaluate(`${fill(PASSWORD, password)}; ${click("dialog[open] [type=submit]")}`)
      }
      await choose("secret.pdf", secret)
      await tab.until("the question", `!!document.querySelector("dialog[open] ${PASSWORD}")`)
      await tab.capture("chat-pdf-password")
      await checks.noteViolations("PDF password", 390)
      await type("wrong")
      await tab.until(
        "a word about the wrong password",
        `/didn.t open it/.test(document.querySelector("dialog[open]")?.textContent)`
      )
      await type("tr0mbone")
      await tab.until("the PDF", attached("secret.pdf"))
      const kept = `(async () => JSON.stringify([
        document.documentElement.outerHTML, { ...localStorage }, { ...sessionStorage }
      ]))()`
      need(!(await tab.evaluate(kept)).includes("tr0mbone"), "the password was kept")

      await choose("again.pdf", secret)
      await tab.until("the question", `!!document.querySelector("dialog[open] ${PASSWORD}")`)
      await tab.press("Escape")
      await tab.until("why it wasn't read", `${ERRORS}.includes("again.pdf is protected by a password")`)
      need((await sendAndSee(tab)).includes("The key is under the mat."), "the PDF's text was not sent")
    }
  },
  {
    name: "reading a PDF shows how far it is and can be cancelled, in Chat and in Search",
    run: async ({ tab, dir }) => {
      for (const { path, input, says, cancel, over } of [
        {
          path: "/app/chat?new=1",
          input: "[data-attach-input]",
          says: NOTE,
          cancel: "[data-composer-note] button",
          over: `${NOTE} === "" && !document.querySelector("[data-attach]").disabled && ${ATTACHED}.length === 0 && ${ERRORS} === ""`
        },
        {
          path: "/app/studio/search",
          input: "[data-text-file]",
          says: `document.querySelector("[data-reading]").textContent`,
          cancel: "[data-cancel]",
          over: `document.querySelector("[data-reading]").hidden && document.querySelector("[data-text-box]").value === "" && document.querySelector("[data-search-error]").hidden`
        }
      ]) {
        await tab.open(path)
        await tab.until("the page", `!!document.querySelector("${input}")`)
        // Its one page waits for the character maps.
        let release = () => {}
        const held = new Promise<undefined>((done) => (release = () => done(undefined)))
        const stop = await tab.intercept("*/vendor/pdfjs-cmaps*", () => held)
        await chooser(tab, dir, input)("held.pdf", shiftJisPdf())
        await tab.until("how far it is", `/Reading held.pdf.*page 1 of 1/s.test(${says})`)
        await tab.capture(`pdf-reading-${path}`)
        await tab.evaluate(click(cancel))
        await tab.until("the reading to end", over)
        release()
        await stop()
        await Bun.sleep(300)
        need(await tab.evaluate(over), "a cancelled PDF came back")
      }
    }
  },
  {
    name: "Search reads a PDF, says which page a passage is on, and reads Japanese without a key to its codes",
    run: async ({ tab, dir }) => {
      await tab.open("/app/studio/search")
      const choose = chooser(tab, dir, "[data-text-file]")
      const chip = (count: string) =>
        `document.querySelector("[data-text-chip]").textContent === "Text · ${count}" && document.querySelector("[data-reading]").hidden`
      const ask = async (question: string) => {
        await tab.evaluate(
          `${fill("#lab-prompt", question)}; document.querySelector("[data-search-form]").requestSubmit()`
        )
        const first = `document.querySelector("[data-results]:not([hidden]) li")?.textContent`
        return (await tab.until("the results", first)) as string
      }
      await choose("garden.pdf", textPdf(["Tomatoes need sun.", null, "The quokka came to the gate."]))
      await tab.until("the PDF to be read", chip("2 passages"))
      const notes = `document.querySelector("[data-search-notes]").textContent`
      need(/Page 2 of garden.pdf has no readable text/.test(await tab.evaluate(notes)), "nothing is said of page 2")
      const result = await ask("quokka gate")
      need(result.includes("Passage 2 · garden.pdf · Page 3"), `the first result is ${result}`)
      await tab.capture("search-pdf")

      const captions = "[Page 9]\n\n\n[Figure 2: The harbour wall failed in 1987]\n\n\nOrdinary text about penguins"
      await choose("captions.pdf", textPdf([captions]))
      await tab.until("the captions to be read", chip("3 passages"))
      const figure = await ask("harbour wall failed")
      need(
        figure.includes("Passage 2 · captions.pdf · Page 1") && figure.includes("[Figure 2: The harbour wall"),
        `a caption was taken for a page: ${figure}`
      )
      await choose("garden.pdf", textPdf(["Tomatoes need sun.", null, "The quokka came to the gate."]))
      await tab.until("the PDF to be read again", chip("2 passages"))

      await choose("scan.pdf", textPdf([null]))
      await tab.until(
        "the refusal",
        `/no readable text/.test(document.querySelector("[data-search-error]").textContent)`
      )
      need(await tab.evaluate(chip("2 passages")), "a refused PDF took the text away")

      await choose("form.pdf", shiftJisPdf())
      await tab.until("the Japanese", `document.querySelector("[data-text-box]").value.includes("${JAPANESE}")`)
    }
  },
  {
    name: "when pdf.js can't be fetched, Chat says so and the next try works",
    run: async ({ tab, dir }) => {
      await openNewChat(tab)
      const choose = chooser(tab, dir, "[data-attach-input]")
      for (const part of ["js/document-pdf-worker", "vendor/pdfjs-cmaps"]) {
        const stop = await tab.intercept(`*/${part}*`, () => ({ status: 404, body: {} }))
        await choose("tides.pdf", shiftJisPdf())
        await tab.until(`why, without its ${part}`, `${ERRORS}.includes("didn’t load")`)
        await stop()
        await tab.evaluate(click("[data-error-box] button"))
      }
      await choose("tides.pdf", shiftJisPdf())
      await tab.until("the PDF", attached("tides.pdf"))
    }
  }
]
