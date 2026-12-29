// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What journeys are made of. */
import { join } from "node:path"
import type { Gateway } from "../gateway.ts"
import { wav } from "../wav.ts"
import type { Web } from "../web.ts"
import type { PageChecks } from "./matrix.ts"
import type { Tab } from "./tab.ts"

export interface Outcome {
  readonly name: string
  readonly ms: number
  /** Undefined when it passed. */
  readonly failure?: string
}

export interface Setting {
  readonly gateway: Gateway
  readonly tab: Tab
  readonly checks: PageChecks
  readonly openTab: () => Promise<Tab>
  readonly dir: string
  readonly web: Web
}

export interface Journey {
  readonly name: string
  readonly run: (setting: Setting) => Promise<void>
}

export const need = (ok: unknown, failure: string) => {
  if (!ok) throw new Error(failure)
}

export const LAST_REPLY = `document.querySelector("[data-messages] article:last-child .reply")?.textContent ?? ""`
export const IS_SENDING = `document.querySelector("[data-stop]")?.hidden === false`

export const fill = (selector: string, value: string) => `(() => {
  const field = document.querySelector(${JSON.stringify(selector)});
  field.value = ${JSON.stringify(value)};
  field.dispatchEvent(new Event("input", { bubbles: true }));
})()`

export const click = (selector: string) => `document.querySelector(${JSON.stringify(selector)}).click()`

/** Nothing is being put in the page by htmx: a click in the moments that takes is lost. */
export const IS_SETTLED = `!document.querySelector(".htmx-added, .htmx-swapping, .htmx-settling")`

/** Makes the microphone take a while to open, and keeps every one for liveMicrophones. */
export const slowMicrophone = `(() => {
  const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  window.microphones = [];
  navigator.mediaDevices.getUserMedia = async (asked) => {
    window.microphoneAsks = (window.microphoneAsks ?? 0) + 1;
    const stream = await open(asked);
    window.microphones.push(...stream.getTracks());
    await new Promise((done) => setTimeout(done, 300));
    window.microphonesGiven = (window.microphonesGiven ?? 0) + 1;
    return stream;
  };
})()`

/** Every microphone asked for has opened, and is off again. */
export const MICROPHONES_OFF = `window.microphoneAsks > 0 && window.microphonesGiven === window.microphoneAsks && window.microphones.every((track) => track.readyState === "ended")`

/** How many runs the gateway still holds for this person. */
export const RUN_COUNT = `fetch("/app/api/_localbase/runs", { headers: { "x-localbase-ui": "1" } }).then((r) => r.json()).then((b) => b.data.length)`

/** Settings asks before turning saving off removes anything. */
export const keepChats = async (tab: Tab, on: boolean) => {
  await tab.open("/app/settings")
  const saving = `document.querySelector("[data-history-toggle]").checked`
  await tab.until("the switch for saving", `!document.querySelector("[data-history-toggle]").disabled`)
  const was: boolean = await tab.evaluate(saving)
  if (was === on) return was
  await tab.evaluate(click("[data-history-toggle]"))
  const said = `/will be saved|won.t be saved/.test(document.querySelector("[data-history-status]").textContent)`
  if (!on) {
    await tab.until(
      "saving to go off, or the question",
      `${said} || !document.querySelector("[data-history-off]").hidden`
    )
    if (!(await tab.evaluate(said))) await tab.evaluate(click("[data-history-off-confirm]"))
  }
  await tab.until("the change of saving", `${said} && ${saving} === ${on}`)
  return was
}

export const openNewChat = async (tab: Tab) => {
  await tab.open("/app/chat?new=1")
  await tab.until("the composer", `!!document.querySelector("#chat-input")`)
}

export const sendMessage = (tab: Tab, text: string) =>
  tab.evaluate(`${fill("#chat-input", text)}; document.querySelector("#composer").requestSubmit()`)

export const replyIncludes = (text: string) => `(${LAST_REPLY}).includes(${JSON.stringify(text)})`

export const makeInStudio = async (tab: Tab, tool: string, prompt: string) => {
  await tab.open(`/app/studio/${tool}`)
  await tab.until("the prompt", `!!document.querySelector("#lab-prompt")`)
  await tab.evaluate(`${fill("#lab-prompt", prompt)}; document.querySelector(".lab-dock button[type=submit]").click()`)
}

export const makePicture = async (tab: Tab, prompt: string) => {
  await makeInStudio(tab, "image", prompt)
  const decoded = `(() => {
    const newest = document.querySelector("#lab-items > li"), image = newest?.querySelector("img");
    return newest?.textContent.includes(${JSON.stringify(prompt)}) && image?.complete && image.naturalWidth > 0;
  })()`
  await tab.until("a picture the browser can decode", decoded, 30_000)
}

/**
 * Chooses a phone's photo to edit: held upright, so its file is turned and says so, as it says where it
 * was taken. The left of the file, the top when upright, is red.
 */
export const chooseOwnPicture = async (tab: Tab) => {
  await tab.open("/app/studio/image")
  await tab.evaluate(`(async () => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 640, height: 400 });
    const context = canvas.getContext("2d");
    for (const [color, x] of [["#c33", 0], ["#36c", 320]]) {
      context.fillStyle = color;
      context.fillRect(x, 0, 320, 400);
    }
    const jpeg = await new Promise((done) => canvas.toBlob(done, "image/jpeg"));
    const turned = [0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0];
    const exif = [...new TextEncoder().encode("Exif\\0\\0"), ...turned, ...new TextEncoder().encode("GPS 52.37")];
    const head = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, exif.length + 2, ...exif]);
    const files = new DataTransfer();
    files.items.add(new File([head, jpeg.slice(2)], "me.jpg", { type: "image/jpeg" }));
    const input = document.querySelector("[data-own-picture]");
    input.files = files.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  })()`)
  await tab.until("the picture to edit", `document.querySelector("form.lab-dock").source.value !== ""`)
}

/** Transcribes a file's few lines, which the fake backend always hears the same. */
export const makeTranscript = async (tab: Tab, dir: string, name = "harbor walk.wav", seconds = 4) => {
  const file = join(dir, name)
  await Bun.write(file, wav(seconds))
  await tab.chooseFile("form[data-transcribe] input[type=file]", file)
}

export const travel = async (name: string, tab: Tab, run: () => Promise<void>): Promise<Outcome> => {
  const began = Date.now()
  try {
    await tab.setScreen(390)
    await run()
    const ms = Date.now() - began
    console.log(`ok    ${name} (${ms} ms)`)
    return { name, ms }
  } catch (error) {
    const failure = error instanceof Error ? error.message : String(error)
    console.log(`FAIL  ${name}\n  ${failure}`)
    return { name, ms: Date.now() - began, failure }
  }
}
