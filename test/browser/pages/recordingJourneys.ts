// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Recordings in Chat: the browser takes the sound out, and the transcription model writes it out in parts. */
import { wav } from "../wav.ts"
import { click, type Journey, need, openNewChat } from "./journey.ts"
import { ATTACHED, attached, chooser, ERRORS, NOTE, sendAndSee } from "./pdfJourneys.ts"

const HARBOR = "The harbor was quiet this morning. A few gulls circled above the boats. Nobody seemed in a hurry."

/**
 * Drops a second of sound as this browser records it, which doesn't say how long it is. It passes for a file of
 * 21 MiB, which is only taken when the browser finds out the length.
 */
const dropRecorded = `(async () => {
  const context = new AudioContext();
  const tone = context.createOscillator();
  const out = context.createMediaStreamDestination();
  tone.connect(out);
  tone.start();
  const recorder = new MediaRecorder(out.stream, { mimeType: "audio/webm;codecs=opus" });
  const chunks = [];
  recorder.ondataavailable = ({ data }) => chunks.push(data);
  const stopped = new Promise((done) => (recorder.onstop = done));
  recorder.start();
  setTimeout(() => recorder.stop(), 1000);
  await stopped;
  await context.close();
  const memo = Object.defineProperty(new File(chunks, "memo.webm", { type: "audio/webm" }), "size", { value: 21 * 1024 * 1024 });
  const drop = new Event("drop", { bubbles: true, cancelable: true });
  document.dispatchEvent(Object.assign(drop, { dataTransfer: { files: [memo], types: ["Files"] } }));
})()`

const dropTwo = `{
  const data = new DataTransfer();
  data.items.add(new File(["no sound at all"], "broken.mp3", { type: "audio/mpeg" }));
  data.items.add(new File(["plain words"], "plain.txt", { type: "text/plain" }));
  document.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
}`

export const RECORDING_JOURNEYS: ReadonlyArray<Journey> = [
  {
    name: "a recording attached in Chat is written out with times, shows how far it is, and Cancel stops it",
    run: async ({ tab, dir, checks }) => {
      const requests = await tab.recordRequests()
      await openNewChat(tab)
      const choose = chooser(tab, dir, "[data-attach-input]")
      const loaded = () => requests.some((url) => url.includes("/read-recording.js"))
      await choose("notes.txt", new TextEncoder().encode("plain words"))
      await tab.until("the text file", attached("notes.txt"))
      need(!loaded(), "what reads recordings was fetched before one was chosen")

      let parts = 0
      let release = () => {}
      const held = new Promise<undefined>((done) => (release = () => done(undefined)))
      let answer: () => Promise<undefined> = async () => undefined
      const stop = await tab.intercept("*/v1/audio/transcriptions", () => {
        parts++
        return answer()
      })
      answer = () => (parts === 2 ? held : Promise.resolve(undefined))
      await choose("harbor walk.wav", wav(70))
      await tab.until("how far it is", `/Writing out harbor walk.wav….*0:[45]\\d of 1:10/s.test(${NOTE})`, 30_000)
      await tab.setScreen(320)
      const fits = "document.documentElement.scrollWidth <= innerWidth"
      need(await tab.evaluate(fits), "the progress is wider than the page at 320 pixels")
      await tab.capture("chat-recording-reading")
      await tab.evaluate(click("[data-composer-note] button"))
      await tab.until("the reading to end", `${NOTE} === ""`)
      release()
      await Bun.sleep(300)
      need(await tab.evaluate(`${ATTACHED}.length === 1 && ${ERRORS} === ""`), "a cancelled recording came back")

      answer = async () => undefined
      parts = 0
      await choose("harbor walk.wav", wav(70))
      await tab.until("the transcript", attached("harbor walk.wavtranscript"), 30_000)
      need(parts === 2, `it was sent in ${parts} parts`)
      const note = "harbor walk.wav was written out by a speech recognition model. It can get words"
      need(await tab.evaluate(`${ERRORS}.includes(${JSON.stringify(note)})`), "that a model wrote it isn't said")
      need(await tab.evaluate(fits), "the attachment is wider than the page at 320 pixels")
      await tab.capture("chat-recording-read")
      await checks.noteViolations("Recording attached", 320)
      await tab.setScreen(390)
      await stop()

      const sent = await sendAndSee(tab)
      need(sent.includes("[A transcript of a recording that is 1:10 long"), `the model was sent ${sent}`)
      need(sent.includes(`\n\n[0:00] ${HARBOR}\n[0:`), `the model was sent ${sent}`)
      const times = [...sent.matchAll(/^\[(\d+:\d\d)\] The harbor/gm)].map(([, time]) => time!)
      need(times.length === 2 && times[1]! >= "0:45" && times[1]! < "1:00", `the times are ${times.join()}`)
    }
  },
  {
    name: "a recording made by a browser can be dropped, and what can't be read is refused with the reason",
    run: async ({ tab, dir }) => {
      await openNewChat(tab)
      await tab.evaluateAsPress(dropRecorded)
      await tab.until("the recording", attached("memo.webmtranscript"), 30_000)
      const choose = chooser(tab, dir, "[data-attach-input]")
      await choose("broken.mp3", new TextEncoder().encode("no sound at all"))
      await tab.until("why", `${ERRORS}.includes("This browser can’t read the sound in broken.mp3.")`)
      // Chosen with one that can be read, it doesn't cost that one, and both are announced.
      await tab.evaluate(dropTwo)
      await tab.until("the one that can be read", `${ATTACHED}.length === 2`)
      const both =
        /^Attached plain\.txt\. broken\.mp3 wasn’t attached\. This browser can’t read the sound in broken\.mp3\./
      await tab.until("both to be announced", `${both}.test(document.querySelector("#chat-status").textContent)`)
      // As the page is where no transcription model is installed.
      await tab.evaluate(`document.querySelector("[data-dictate]").dataset.model = ""`)
      await choose("walk.wav", wav(2))
      await tab.until("what to do", `/none is ready here. Get one under Models, such as Whisper/.test(${ERRORS})`)
      need(await tab.evaluate(`${ATTACHED}.length === 2`), "a recording that wasn't read was attached")
    }
  }
]
