// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The microphone never stays on after a recording that didn't start, or that nobody waits for. */
import { expect, test } from "bun:test"
import { script, useGlobals } from "./support.ts"

const globals = useGlobals()

/** A microphone that opens when told to, and a page with the panel's clock on it. */
const setup = async (broken: "AudioContext" | "MediaRecorder" | "start" | "" = "", stopsLate = false) => {
  const recorders: Array<EventTarget> = []
  const opened: Array<{ readonly allow: () => void; live: boolean }> = []
  const place = { isConnected: true, textContent: "", style: {} }
  const getUserMedia = () =>
    new Promise((resolve) => {
      const microphone = { live: false, allow: () => {} }
      microphone.allow = () => {
        microphone.live = true
        resolve({ getTracks: () => [{ stop: () => (microphone.live = false) }] })
      }
      opened.push(microphone)
    })
  class AudioContext {
    constructor() {
      if (broken === "AudioContext") throw new Error("no more contexts")
    }
    createAnalyser = () => ({ getFloatTimeDomainData: () => {} })
    createMediaStreamSource = () => ({ connect: () => {} })
    resume = async () => {}
    close = async () => {}
  }
  class MediaRecorder extends EventTarget {
    state = "inactive"
    mimeType = "audio/webm"
    constructor() {
      super()
      if (broken === "MediaRecorder") throw new Error("not supported")
      recorders.push(this)
    }
    start() {
      if (broken === "start") throw new Error("no tracks")
      this.state = "recording"
    }
    stop() {
      this.state = "inactive"
      if (!stopsLate) this.dispatchEvent(new Event("stop"))
    }
  }
  globals({
    navigator: { mediaDevices: { getUserMedia } },
    window: { addEventListener: () => {} },
    AudioContext,
    MediaRecorder,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {}
  })
  const { record, dropRecording, isRecording } = await script("record", true)
  const done: Array<unknown> = []
  const start = () => record({ find: () => place, max: 30, done: (blob: unknown) => done.push(blob) })
  return { opened, place, done, start, dropRecording, isRecording, recorders }
}

test.each(["AudioContext", "MediaRecorder", "start"] as const)("%s failing turns it off and says so", async (part) => {
  const { opened, start, isRecording } = await setup(part)
  const recording = start()
  opened[0]!.allow()
  await expect(recording).rejects.toThrow("could not record")
  expect([opened[0]!.live, isRecording()]).toEqual([false, false])
})

test("one that is starting counts as recording, and dropping it turns the microphone off", async () => {
  const { opened, start, dropRecording, isRecording, done } = await setup()
  const recording = start()
  expect(isRecording()).toBe(true)
  dropRecording()
  expect(isRecording()).toBe(false)
  opened[0]!.allow()
  expect([await recording, opened[0]!.live, done]).toEqual([undefined, false, [null]])
})

test("a dropped one says so before the next starts, and nothing when its recorder stops later", async () => {
  const { opened, start, done, dropRecording, isRecording, recorders } = await setup("", true)
  const first = start()
  opened[0]!.allow()
  await first
  dropRecording()
  expect([opened[0]!.live, done]).toEqual([false, [null]])
  const second = start()
  opened[1]!.allow()
  await second
  recorders[0]!.dispatchEvent(new Event("stop"))
  expect([done, opened[1]!.live, isRecording()]).toEqual([[null], true, true])
  dropRecording()
})

test("leaving the page while it opens turns it off", async () => {
  const { opened, place, start } = await setup()
  const recording = start()
  place.isConnected = false
  opened[0]!.allow()
  expect([await recording, opened[0]!.live]).toEqual([undefined, false])
})

test("a second start ends the first, and Stop ends the one that runs", async () => {
  const { opened, start, done, isRecording } = await setup()
  const first = start()
  const second = start()
  for (const microphone of opened) microphone.allow()
  expect(await first).toBeUndefined()
  const session = await second
  expect(opened.map((o) => o.live)).toEqual([false, true])
  session.stop()
  expect([opened[1]!.live, isRecording(), done]).toEqual([false, false, [null, expect.any(Blob)]])
})
