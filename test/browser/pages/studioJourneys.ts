// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The Studio tools, voices and Running, past their first result. */
import { join } from "node:path"
import { wav } from "../wav.ts"
import {
  chooseOwnPicture,
  click,
  fill,
  IS_SETTLED,
  type Journey,
  makeInStudio,
  LAST_REPLY,
  makePicture,
  makeTranscript,
  MICROPHONES_OFF,
  need,
  openNewChat,
  RUN_COUNT,
  sendMessage,
  slowMicrophone
} from "./journey.ts"
import type { Tab } from "./tab.ts"

const NEWEST = `document.querySelector("#lab-items > li")`
const newestSays = (text: string) => `(${NEWEST}?.textContent ?? "").includes(${JSON.stringify(text)})`
/** Presses a button of the newest item once htmx has bound it, which is a moment after each swap. */
const pressInNewest = async (tab: Tab, label: string) => {
  const press = `(() => {
    if (!(${IS_SETTLED})) return false;
    const named = (button) => (button.getAttribute("aria-label") ?? button.textContent.trim()).startsWith("${label}");
    const button = [...(${NEWEST}?.querySelectorAll("button") ?? [])].find(named);
    button?.click();
    return !!button;
  })()`
  await tab.until(`a ${label} button`, press)
}

const chooseTemplate = (id: string) =>
  `${click("[data-open-sheet=decide-template]")}; ${click(`#decide-template [data-template="${id}"]`)}`
const decide = async (tab: Tab, situation: string) => {
  await tab.evaluate(
    `${fill("#decide-situation", situation)}; document.querySelector("#decide button[type=submit]").click()`
  )
}
const VERDICT = `document.querySelector("[data-result] .decide-word")?.textContent`
const BATCH = `document.querySelector("[data-batch-summary]")?.textContent ?? ""`

export const STUDIO_JOURNEYS: ReadonlyArray<Journey> = [
  {
    name: "a picture goes on being made while away, can be stopped, and can be removed",
    run: async ({ tab }) => {
      await makeInStudio(tab, "image", "fake:slow-image a lighthouse")
      await tab.until("the picture to start", newestSays("Stop"))
      await tab.open("/app/models")
      await tab.open("/app/studio/image")
      await pressInNewest(tab, "Stop")
      await tab.until("the stopped picture", newestSays("Stopped."))
      await tab.until("the announcement", `document.getElementById("lab-said").textContent === "Stopped."`)
      const items = await tab.evaluate(`document.querySelectorAll("#lab-items > li").length`)
      const runs = await tab.evaluate(RUN_COUNT)
      await pressInNewest(tab, "Remove")
      await tab.until("the picture to go", `document.querySelectorAll("#lab-items > li").length === ${items - 1}`)
      need((await tab.evaluate(RUN_COUNT)) === runs - 1, "its run is still on the gateway")
    }
  },
  {
    name: "a picture that doesn't come says whether it is gone, and isn't asked for over and over",
    run: async ({ tab }) => {
      await makePicture(tab, "a paper boat")
      const words = `${NEWEST}?.querySelector("[data-result-gone]:not([hidden]) b")?.textContent`
      for (const [status, says] of [
        [503, "Couldn’t be loaded. Reload to try again."],
        [404, "No longer available"]
      ] as const) {
        let asked = 0
        const stop = await tab.intercept("*/app/lab/results/*", () => {
          asked++
          return { status, body: {} }
        })
        try {
          await tab.open("/app/studio/image")
          await tab.until(`the words for ${status}`, `${words} === ${JSON.stringify(says)}`)
          need(await tab.evaluate(`${NEWEST}.querySelector("[data-result-img]").hidden`), "a broken picture is shown")
          const before = asked
          await tab.evaluate(`document.dispatchEvent(new CustomEvent("htmx:afterSettle", { detail: {} }))`)
          await Bun.sleep(300)
          need(asked === before, `asked ${asked - before} times more`)
        } finally {
          await stop()
        }
      }
      await tab.open("/app/studio/image")
      await tab.until("the picture", `${NEWEST}?.querySelector("[data-result-img]")?.naturalWidth > 0`)
    }
  },
  {
    name: "a saved picture carries its prompt, and a shared one does not",
    run: async ({ tab }) => {
      await makePicture(tab, "a secret garden")
      await tab.evaluate(`(() => {
        window.promptIn = async (blob) => new TextDecoder("latin1").decode(await blob.arrayBuffer()).includes("parameters\\0a secret garden");
        navigator.canShare = () => true;
        navigator.share = async ({ files }) => { window.shared = { type: files[0].type, prompt: await promptIn(files[0]) }; };
        document.querySelector("#lab-items .image-open").click();
      })()`)
      const share = `document.querySelector("dialog.viewer[open] [data-share]")`
      await tab.until("the viewer", `!!${share}`)
      need(
        await tab.evaluate(`fetch(${share}.dataset.share).then((r) => r.blob()).then(promptIn)`),
        "Save loses the prompt"
      )
      await tab.evaluate(`${share}.click()`)
      const { type, prompt } = await tab.until("the share", "window.shared")
      need(type === "image/png" && !prompt, `it shared ${type}, ${prompt ? "with" : "without"} the prompt`)
    }
  },
  {
    name: "the resolution can be chosen only for a model that makes large pictures",
    run: async ({ tab }) => {
      await tab.open("/app/studio/image")
      const offered = (model: string) =>
        tab.evaluate(`(() => {
          document.querySelector('.lab-dock [name=model][value="${model}"]').click();
          const sent = new FormData(document.querySelector(".lab-dock")).get("resolution");
          return { shown: !document.querySelector("[data-resolution]").hidden, sent };
        })()`)
      const large = await offered("juggernaut-xl-v9")
      await tab.evaluate(click(".lab-dock [name=resolution][value=large]"))
      const small = await offered("dreamshaper-8-lcm")
      const again = await offered("juggernaut-xl-v9")
      need(large.shown && large.sent === "standard", `the large model offers ${JSON.stringify(large)}`)
      need(!small.shown && small.sent === null, `the small model offers ${JSON.stringify(small)}`)
      need(again.shown && again.sent === "large", `the choice became ${JSON.stringify(again)}`)
    }
  },
  {
    name: "a photo of one's own can be edited: upright, and without where it was taken",
    run: async ({ tab }) => {
      await chooseOwnPicture(tab)
      const sent = await tab.evaluate(`(async () => {
        const blob = await (await fetch(document.querySelector("[data-image-source] img").src)).blob();
        const image = await createImageBitmap(blob);
        const context = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height }).getContext("2d");
        context.drawImage(image, 0, 0);
        const [red, , blue] = context.getImageData(image.width / 2, 20, 1, 1).data;
        const says = new TextDecoder("latin1").decode(await blob.arrayBuffer());
        return { width: image.width, height: image.height, redOnTop: red > blue, place: /Exif|eXIf|GPS/.test(says) };
      })()`)
      need(sent.height > sent.width && sent.redOnTop, `it isn't upright: ${JSON.stringify(sent)}`)
      need(sent.width % 64 === 0 && sent.height % 64 === 0, `its size is ${sent.width}x${sent.height}`)
      need(!sent.place, "it still says where it was taken")
      await tab.evaluate(
        `${fill("#lab-prompt", "a red and blue flag")}; document.querySelector(".lab-dock button[type=submit]").click()`
      )
      await tab.until(
        "the edited picture",
        `/Edited/.test(${NEWEST}?.querySelector(".image-facts")?.textContent)`,
        30_000
      )
      need(
        await tab.evaluate(`document.querySelector("[data-image-source]").hidden`),
        "the next one would be an edit too"
      )
    }
  },
  {
    name: "a picture is animated from its viewer, at the video model's own size",
    run: async ({ tab }) => {
      await makePicture(tab, "a kite over the dunes")
      await tab.evaluate(click("#lab-items .image-open"))
      await tab.evaluate(`document.querySelector("dialog.viewer[open] a[href*='/app/studio/video']").click()`)
      const input = `document.querySelector("[data-video-source]")`
      await tab.until("the starting picture", `${input}?.files.length === 1`)
      const size = await tab.evaluate(
        `createImageBitmap(${input}.files[0]).then((image) => image.width + "x" + image.height)`
      )
      need(size === "480x832", `it is ${size}`)
      need(await tab.evaluate(`!document.querySelector("[data-video-start]").hidden`), "the page doesn't show it")
      await tab.evaluate(click("[data-video-clear]"))
      await tab.until(
        "the picture to go",
        `${input}.files.length === 0 && document.querySelector("[data-video-start]").hidden`
      )
    }
  },
  {
    name: "a long script is spoken in parts, and Stop keeps the parts it has",
    run: async ({ tab }) => {
      const script = "fake:slow The harbor was quiet this morning, and the boats were still. ".repeat(70)
      await makeInStudio(tab, "speech", script)
      await tab.until("the third part", `/Making part [3-9]/.test(${NEWEST}?.textContent)`, 40_000)
      await pressInNewest(tab, "Stop")
      const kept = `/Stopped after part \\d+ of \\d+/.test(${NEWEST}?.textContent) && !!${NEWEST}.querySelector("audio")`
      await tab.until("what was made, with a player", kept, 30_000)
    }
  },
  {
    name: "a transcript is still there after leaving, with working SRT, VTT and text files",
    run: async ({ tab, dir }) => {
      const file = join(dir, "exports.wav")
      await Bun.write(file, wav(4))
      await tab.open("/app/studio/transcribe")
      const earlier = await tab.evaluate(`${NEWEST}?.id ?? ""`)
      await tab.chooseFile("form[data-transcribe] input[type=file]", file)
      const made = `${NEWEST}?.id !== ${JSON.stringify(earlier)} && !!${NEWEST}?.querySelector("[data-seek]")`
      await tab.until("the transcript", made, 30_000)
      await tab.open("/app/studio/transcribe")
      const exports = await tab.evaluate(`(async () => {
        const files = {};
        for (const link of ${NEWEST}.querySelectorAll("a[download]")) {
          files[new URL(link.href).searchParams.get("format")] = await (await fetch(link.href)).text();
        }
        return files;
      })()`)
      need(/^1\n00:00:00,000 --> [\d:,]+\n/.test(exports.srt), `SRT: ${exports.srt}`)
      need(/^WEBVTT\n\n00:00:00\.000/.test(exports.vtt), `VTT: ${exports.vtt}`)
      need(/harbor/.test(exports.txt), `text: ${exports.txt}`)
    }
  },
  {
    name: "a picture to animate is kept when the video model changes while it loads",
    run: async ({ tab }) => {
      await makePicture(tab, "a paper kite")
      const link = await tab.evaluate(`document.querySelector("#lab-items > li a[href*='video?picture=']").href`)
      const release = Promise.withResolvers<undefined>()
      const stop = await tab.intercept("*/app/lab/results/*", () => release.promise)
      try {
        await tab.evaluate(`location.href = ${JSON.stringify(link)}`)
        const model = `document.querySelector("form[data-video-form] [name=model]")`
        await tab.until("the video form", `location.pathname === "/app/studio/video" && !!${model} && ${IS_SETTLED}`)
        await tab.evaluate(`${model}.dispatchEvent(new Event("change", { bubbles: true }))`)
        release.resolve(undefined)
        await tab.until("the starting picture", `document.querySelector("[data-video-source]").files.length === 1`)
        need(await tab.evaluate(`!document.querySelector("[data-video-start]").hidden`), "the picture isn't shown")
      } finally {
        release.resolve(undefined)
        await stop()
      }
    }
  },
  {
    name: "a language is found by its own name, and a corrected transcript is what its files hold",
    run: async ({ tab, dir }) => {
      await tab.open("/app/studio/transcribe")
      await tab.evaluate(`${click("[data-open-sheet=lab-language]")}; ${fill("[data-language-find]", "espanol")}`)
      const shown = `[...document.querySelectorAll("[data-languages] label:not([hidden])")].map((l) => l.textContent.trim()).join()`
      need((await tab.evaluate(shown)) === "Spanish", `it found ${await tab.evaluate(shown)}`)
      await tab.evaluate(`document.querySelector("[data-language-find]").focus()`)
      await tab.press("Enter")
      await tab.until("the language", `document.querySelector("[data-chip-label=language]").textContent === "Spanish"`)
      need(!(await tab.evaluate(`document.getElementById("lab-language").open`)), "the list stayed open")

      const before = await tab.evaluate(`${NEWEST}?.id ?? ""`)
      await makeTranscript(tab, dir)
      const made = `!!${NEWEST}?.querySelector("[data-seek]") && ${NEWEST}.id !== ${JSON.stringify(before)}`
      await tab.until("the transcript", made, 30_000)
      const audio = `${NEWEST}.querySelector("audio")`
      await tab.until("the player", `${audio}.readyState > 0`)
      await tab.evaluate(`${NEWEST}.querySelectorAll("[data-seek]")[1].click()`)
      const playing = `${NEWEST}.querySelector("[aria-current]")?.textContent ?? ""`
      await tab.until("the line being played", `/gulls/.test(${playing})`)
      await tab.evaluate(`${NEWEST}.querySelector("[data-speed]").click()`)
      await tab.until(
        "the faster speed",
        `${audio}.playbackRate === 1.5 && ${NEWEST}.querySelector("[data-speed]").textContent === "1.5×"`
      )

      await pressInNewest(tab, "Correct the words")
      const line = `${NEWEST}.querySelectorAll("textarea[name=line]")[1]`
      await tab.until("the lines, ready to type in", `document.activeElement === ${NEWEST}.querySelector("textarea")`)
      await tab.evaluate(`${line}.value = "A few terns circled above the boats."`)
      await pressInNewest(tab, "Save")
      await tab.until("the corrected line", `${newestSays("terns")} && !${NEWEST}.querySelector("textarea")`)
      const file = `fetch(${NEWEST}.querySelector("a[href*='format=srt']").href)`
      const srt = await tab.evaluate(`${file}.then(async (r) => r.headers.get("content-disposition") + await r.text())`)
      need(/harbor walk\.srt/.test(srt) && /terns/.test(srt) && !/gulls/.test(srt), `SRT: ${srt}`)
    }
  },
  {
    name: "transcript corrections stay while another one is made, the player plays on, and lines fit their fields",
    run: async ({ tab, dir }) => {
      await tab.open("/app/studio/transcribe")
      const before = await tab.evaluate(`${NEWEST}?.id ?? ""`)
      await makeTranscript(tab, dir, "long walk.wav", 30)
      const made = `!!${NEWEST}?.querySelector("[data-seek]") && ${NEWEST}.id !== ${JSON.stringify(before)} && ${IS_SETTLED}`
      await tab.until("the transcript", made, 30_000)
      const id = await tab.evaluate(`${NEWEST}.id`)
      const item = `document.getElementById(${JSON.stringify(id)})`
      const audio = `${item}.querySelector("audio")`
      await tab.until("the player", `${audio}.readyState > 0`)
      await tab.evaluateAsPress(
        `${item}.querySelectorAll("[data-seek]")[1].click(); ${audio}.addEventListener("pause", () => { window.paused = true; })`
      )
      await tab.until("the player to play", `${audio}.currentTime > 1.3`)
      await pressInNewest(tab, "Correct the words")
      const line = `${item}.querySelectorAll("textarea[name=line]")[1]`
      await tab.until("the lines", `!!${line} && ${IS_SETTLED}`)
      const at = await tab.evaluate(`${audio}.currentTime`)
      await tab.until("the player to play on", `!${audio}.paused && ${audio}.currentTime > ${at} + 0.3`)

      const words = "A few terns circled above the boats, and then they came down to the water one after the other."
      await tab.evaluate(
        `${line}.value = ${JSON.stringify(words)}; ${line}.dispatchEvent(new Event("input", { bubbles: true }))`
      )
      const fits = `${line}.scrollHeight <= ${line}.clientHeight + 1`
      need(await tab.evaluate(fits), "the line is cut off once typed")
      const tall = await tab.evaluate(`${line}.clientHeight`)
      await tab.setScreen(320)
      await tab.until("the line to fit a narrower screen", `${fits} && ${line}.clientHeight > ${tall}`)
      await tab.setScreen(390)
      await tab.until("the line to fit the wider screen", `${fits} && ${line}.clientHeight === ${tall}`)

      await tab.evaluate(fill("[data-words]", "fake:slow"))
      await makeTranscript(tab, dir)
      await tab.until("another being made", `${NEWEST}.id !== ${JSON.stringify(id)} && ${newestSays("Stop")}`)
      await tab.until("the other one", `!!${NEWEST}.querySelector("[data-seek]") && ${IS_SETTLED}`, 30_000)
      need((await tab.evaluate(`${line}?.value`)) === words, "the correction is gone")
      need(await tab.evaluate(`!window.paused && !${audio}.paused`), "the player stopped")

      const link = await tab.whenAsked(false, click("nav a[href='/app/voices']"))
      need(link === "confirm Leave without saving your corrections?", `a link asked: ${link}`)
      const away = await tab.whenAsked(false, `location.href = "/app/studio"`)
      need(away === "beforeunload", `leaving asked: ${away}`)
      need((await tab.evaluate(`${line}?.value`)) === words, "the correction is gone after staying")
      await tab.evaluate(`[...${item}.querySelectorAll("button")].find((b) => b.textContent === "Cancel").click()`)
      await tab.until("the lines to close", `!${item}.querySelector("textarea") && ${IS_SETTLED}`)
    }
  },
  {
    name: "a transcript of a file with HTML in its name shows the name and doesn't run it",
    run: async ({ tab, dir }) => {
      const name = `<img src=x onerror="window.injected=1"> 100%`
      await tab.open("/app/studio/transcribe")
      await makeTranscript(tab, dir, `${name}.wav`)
      await tab.until("the name", `${newestSays(name)} && !!${NEWEST}.querySelector("[data-seek]")`, 30_000)
      await tab.open("/app/studio")
      await tab.until(
        "the name under Recent",
        `document.querySelector("main").textContent.includes(${JSON.stringify(name)})`
      )
      need(!(await tab.evaluate(`!!window.injected || !!document.querySelector("img[src=x]")`)), "the name was HTML")
    }
  },
  {
    name: "recording ends every microphone after two presses, and when the page or sheet goes while it opens",
    run: async ({ tab }) => {
      await tab.open("/app/studio/transcribe")
      await tab.evaluate(slowMicrophone)
      const press = click("[data-record-start]")
      await tab.evaluate(`${press}; ${press}`)
      await tab.until("the recording", `!document.querySelector("[data-record-panel]").hidden`)
      await tab.evaluate(press)
      await Bun.sleep(1000) // a recording needs a length, and another microphone the time to open
      await tab.evaluate(click("[data-record-stop]"))
      await tab.until("every microphone to be off", MICROPHONES_OFF)
      need((await tab.evaluate("window.microphoneAsks")) === 1, "a second press asked for the microphone again")

      await tab.until("the transcript", `!!${NEWEST}?.querySelector("[data-seek]") && ${IS_SETTLED}`, 30_000)
      await tab.evaluate(`${press}; ${click("nav a[href='/app/voices']")}`)
      await tab.until("My voices", `!!document.querySelector("#voice-add")`)
      need(await tab.evaluate("!!window.microphones"), "the page loaded anew, so this shows nothing")
      await tab.until("the microphone to be off after leaving", MICROPHONES_OFF)

      await tab.until("the page to settle", IS_SETTLED)
      const record = click("#voice-add [data-record]")
      await tab.evaluate(`${click("[data-open-sheet=voice-add]")}; ${record}; ${record}`)
      const asks = await tab.evaluate("window.microphoneAsks")
      need(asks === 3, `it asked for the microphone ${asks} times, not 3`)
      await tab.evaluate(`document.getElementById("voice-add").close()`)
      await tab.until("the microphone to be off after closing", MICROPHONES_OFF)
      need(await tab.evaluate(`document.querySelector("#voice-add [data-record-panel]").hidden`), "it still records")
    }
  },
  {
    name: "a transcript that fails can be tried again without choosing the file again",
    run: async ({ tab, dir }) => {
      await tab.open("/app/studio/transcribe")
      const items = `document.querySelectorAll("#lab-items .lab-item-transcribe").length`
      const before = await tab.evaluate(items)
      await tab.evaluate(fill("[data-words]", "fake:die-body"))
      await makeTranscript(tab, dir)
      await tab.until("the failure", `!!${NEWEST}?.querySelector("[role=alert]")`, 30_000)
      await pressInNewest(tab, "Try again")
      await tab.until("another run", `${items} === ${before + 2}`, 30_000)
    }
  },
  {
    name: "a recording that fails to send is kept, and Send again transcribes it",
    run: async ({ tab }) => {
      await tab.open("/app/studio/transcribe")
      const items = `document.querySelectorAll("#lab-items .lab-item-transcribe").length`
      const before = await tab.evaluate(items)
      await tab.evaluate(click("[data-record-start]"))
      await tab.until("the recording", `!document.querySelector("[data-record-panel]").hidden`)
      await Bun.sleep(1200) // a recording needs a length
      await tab.setOffline(true)
      try {
        await tab.evaluate(click("[data-record-stop]"))
        const kept = `!document.querySelector("[data-keep]").hidden && /still here/.test(document.querySelector("[data-keep-said]").textContent)`
        await tab.until("the kept recording", kept)
      } finally {
        await tab.setOffline(false)
      }
      await tab.evaluate(click("[data-keep-send]"))
      await tab.until(
        "the transcript",
        `${items} === ${before + 1} && !!${NEWEST}.querySelector("[data-seek]")`,
        30_000
      )
      need(await tab.evaluate(`document.querySelector("[data-keep]").hidden`), "it still offers to send it again")
    }
  },
  {
    name: "Decisions says how sure it is, in words",
    run: async ({ tab }) => {
      await tab.open("/app/studio/decisions")
      for (const [situation, word] of [
        ["A parcel never arrived", "Strongly favored"],
        ["fake:close it could be either", "Close call"],
        ["fake:unsure", "Unsure"]
      ] as const) {
        await tab.evaluate(chooseTemplate("route"))
        await decide(tab, situation)
        await tab.until(`the answer "${word}"`, `${VERDICT} === ${JSON.stringify(word)}`)
      }
      need(await tab.evaluate(`location.search === ""`), "the question is in the address")
    }
  },
  {
    name: "a decision can be stopped, and a reload finds the one still running",
    run: async ({ tab }) => {
      await tab.open("/app/studio/decisions")
      await tab.evaluate(chooseTemplate("route"))
      await decide(tab, "fake:slow one")
      await tab.until("Stop", `!!document.querySelector("[data-result] [data-stop]")`)
      await tab.evaluate(click("[data-result] [data-stop]"))
      const form = `document.querySelector("[data-result]").hidden && document.querySelector("#decide-situation").value === "fake:slow one"`
      await tab.until("the form with its text", form)
      await decide(tab, "fake:slow one")
      await tab.until("the run", `!!document.querySelector("[data-result] [data-stop]")`)
      await Bun.sleep(300) // the page notes the run once the gateway has accepted it
      await tab.open("/app/studio/decisions")
      await tab.until("its answer after the reload", `${VERDICT} === "Strongly favored"`, 20_000)
    }
  },
  {
    name: "a decision that fails says why, and can be tried again",
    run: async ({ tab }) => {
      await tab.open("/app/studio/decisions")
      await tab.evaluate(chooseTemplate("route"))
      const refused = { status: 409, body: { error: { message: "No room for this model." } } }
      const stop = await tab.intercept("*/v1/systemone*", () => refused)
      const alert = `document.querySelector("[data-result] [role=alert]")?.textContent`
      try {
        await decide(tab, "A parcel never arrived")
        await tab.until("the reason", `${alert} === "No room for this model."`)
      } finally {
        await stop()
      }
      await tab.evaluate(click("[data-result] button[form=decide]"))
      await tab.until("the answer", `${VERDICT} === "Strongly favored"`)
    }
  },
  {
    name: "a batch of decisions counts what needs review, and a lost connection pauses it",
    run: async ({ tab }) => {
      await tab.open("/app/studio/decisions")
      await tab.evaluate(`${chooseTemplate("route")}; ${click("[data-batch-chip]")}`)
      await decide(tab, "one\nfake:close two\nfake:unsure three\nfour")
      await tab.until("the batch", `(${BATCH}) === "4 of 4 done, 2 to review"`, 30_000)

      await tab.evaluate(click("[data-edit]"))
      await decide(tab, "fake:slow a\nfake:slow b\nfake:slow c")
      await tab.until("the first row", `(${BATCH}).startsWith("1 of 3")`, 30_000)
      await tab.setOffline(true)
      try {
        // The page tries a request it cannot start for 30 seconds before it pauses.
        const paused = `/Lost the connection/.test(document.querySelector("[data-batch-paused]").textContent) && !document.querySelector("[data-batch-continue]").hidden`
        await tab.until("the pause", paused, 45_000)
      } finally {
        await tab.setOffline(false)
      }
      await tab.evaluate(click("[data-batch-continue]"))
      await tab.until("the rest", `(${BATCH}).startsWith("3 of 3 done")`, 30_000)
    }
  },
  {
    name: "a voice can be added, and then deleted",
    run: async ({ tab, dir }) => {
      const file = join(dir, "voice.wav")
      await Bun.write(file, wav(5))
      await tab.open("/app/voices")
      await tab.evaluate(click("[data-open-sheet=voice-add]"))
      await tab.chooseFile("#voice-add input[type=file]", file)
      const ready = `/^Ready/.test(document.querySelector("#voice-add [data-audio-status]").textContent)`
      await tab.until("the recording to be read", ready)
      await tab.evaluate(`(() => {
        const form = document.querySelector("#voice-add form");
        form.name.value = "Night watch";
        form.consent.checked = true;
        form.querySelector("button[type=submit]").click();
      })()`)
      const row = `[...document.querySelectorAll("#voice-list li")].find((li) => li.textContent.includes("Night watch"))`
      await tab.until("the voice in the list", `!document.getElementById("voice-add").open && !!${row}`)
      await tab.evaluate(`${row}.querySelector("form[hx-post$='/delete']").requestSubmit()`)
      await tab.until("the voice to go", `!${row}`)
    }
  },
  {
    name: "recording a voice shows the time, and stops by itself at the limit",
    run: async ({ tab }) => {
      await tab.open("/app/voices")
      await tab.evaluate(`document.querySelector("#voice-add form").dataset.recordMost = "4"`)
      await tab.evaluate(`${click("[data-open-sheet=voice-add]")}; ${click("#voice-add [data-record]")}`)
      await tab.until(
        "the clock",
        `document.querySelector("#voice-add [data-record-time]").textContent === "0:02 of 0:04"`
      )
      const ready = `/^Ready. It stopped at 4 s/.test(document.querySelector("#voice-add [data-audio-status]").textContent)`
      await tab.until("the end", ready)
      const seconds = await tab.evaluate(
        `document.querySelector("#voice-add [data-audio-input]").files[0].arrayBuffer().then((b) => new AudioContext().decodeAudioData(b)).then((a) => a.duration)`
      )
      need(seconds > 3 && seconds <= 4, `it is ${seconds} s long`)
    }
  },
  {
    name: "Running shows a loaded model, and Free memory asks before it unloads",
    run: async ({ tab }) => {
      await openNewChat(tab)
      await sendMessage(tab, "fake:reply loaded now")
      await tab.until("the model to load", `(${LAST_REPLY}).trim() === "loaded now"`)
      await tab.open("/app/models/running")
      await tab.evaluate(click("#running-live [data-open-sheet='unload-sheet']"))
      const asks = `/Anything running on it finishes first/.test(document.querySelector("#unload-sheet[open]")?.textContent)`
      await tab.until("the question", asks)
      await tab.evaluate(click("#unload-sheet button.btn-primary"))
      await tab.until(
        "the announcement",
        `/^Freed/.test(document.getElementById("running-status").textContent)`,
        20_000
      )
      need(
        !(await tab.evaluate(`!!document.querySelector("[data-open-sheet='unload-sheet']")`)),
        "the model is still listed"
      )
    }
  }
]
