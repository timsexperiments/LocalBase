// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The Studio tools, voices and Running, past their first result. */
import { join } from "node:path"
import { wav } from "../wav.ts"
import {
  click,
  fill,
  type Journey,
  makeInStudio,
  LAST_REPLY,
  makePicture,
  need,
  openNewChat,
  RUN_COUNT,
  sendMessage
} from "./journey.ts"
import type { Tab } from "./tab.ts"

const NEWEST = `document.querySelector("#lab-items > li")`
const newestSays = (text: string) => `(${NEWEST}?.textContent ?? "").includes(${JSON.stringify(text)})`
/** Presses a button of the newest item once htmx has bound it, which is a moment after each swap. */
const pressInNewest = async (tab: Tab, label: string) => {
  const press = `(() => {
    if (document.querySelector(".htmx-added, .htmx-swapping, .htmx-settling")) return false;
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
