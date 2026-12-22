// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Converting a finished video with ffmpeg: what is accepted, and what is refused. */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { Converter, readProgress } from "../../src/video/convert.ts"
import { VideoError } from "../../src/video/errors.ts"
import type { Media } from "../../src/video/jobs.ts"
import { failureOf, run } from "../effects.ts"
import { tempDir } from "../tempDirs.ts"
import { fakeFfmpeg, media, MP4 } from "./videotest.ts"

const UNFINISHED = "Video converter did not finish."
const FAILED = "Video conversion failed or produced incomplete frames."
const NOT_AVI = "Video conversion requires a bounded AVI artifact."

test.each<[string, ReadonlyArray<string>, number | string]>([
  ["the last frame count", ["frame=1\nframe=33\nprogress=continue\nprogress=end\n"], 33],
  ["a count split between reads", ["frame=3", "3\nprogress=end\n"], 33],
  ["no count", ["progress=end\n"], -1],
  ["no end", ["frame=33\n"], UNFINISHED],
  ["an end without its newline", ["frame=33\nprogress=end"], UNFINISHED],
  ["a line at the limit", [`${"x".repeat(4095)}\nprogress=end\n`], -1],
  ["a line past the limit", [`${"x".repeat(4097)}\nprogress=end\n`], "Invalid video converter progress."]
])("progress with %s", (_, chunks, expected) => {
  const read = readProgress(chunks.map((text) => new TextEncoder().encode(text)))
  expect(read instanceof VideoError ? read.message : read).toBe(expected)
})

/** Converts with this ffmpeg; it must leave nothing in the job's directory. */
const convert = (ffmpeg: string, input: Media = media(), timeoutMs?: number) => {
  const dir = tempDir()
  const converted = Converter.make({ ensure: Effect.succeed(ffmpeg), timeoutMs }).pipe(
    Effect.flatMap((converter) => converter.prepare(input, dir, 1 << 20))
  )
  return Effect.ensuring(
    converted,
    Effect.sync(() => expect(fs.readdirSync(dir)).toEqual([]))
  )
}

test("a conversion gives the MP4", async () => {
  const { data, ...about } = await run(convert(fakeFfmpeg({})))
  expect(about).toMatchObject({ format: "mp4", mimeType: "video/mp4", frames: 33 })
  expect(Buffer.from(data).toString("latin1")).toBe(MP4)
})

test.each<[string, () => ReturnType<typeof convert>, string]>([
  ["another format", () => convert("/bin/false", media({ format: "webm" })), NOT_AVI],
  [
    "a file that is not what it says",
    () => convert("/bin/false", media({ data: new TextEncoder().encode("RIFF\0\0\0\0WEBP") })),
    NOT_AVI
  ],
  ["an ffmpeg from the PATH", () => convert("ffmpeg"), "Video converter must use a managed absolute path."],
  ["missing frames", () => convert(fakeFfmpeg({ progress: "frame=32\nprogress=end\n" })), FAILED],
  ["a failing exit code", () => convert(fakeFfmpeg({ end: "exit 1" })), FAILED],
  ["an ffmpeg that is killed", () => convert(fakeFfmpeg({ end: "kill -KILL $$" })), FAILED],
  ["progress without an end", () => convert(fakeFfmpeg({ progress: "frame=33\n" })), FAILED],
  [
    "too little output",
    () => convert(fakeFfmpeg({ output: "short" })),
    "Converted video exceeds its size limit or is empty."
  ],
  [
    "output that is no MP4",
    () => convert(fakeFfmpeg({ output: MP4.replace("ftyp", "moov") })),
    "Video converter returned an unexpected format."
  ],
  ["too much time", () => convert(fakeFfmpeg({ sleep: 5 }), media(), 200), "Video conversion timed out."]
])("a conversion with %s is refused", async (_, conversion, message) => {
  expect((await failureOf(conversion()))?.message).toBe(message)
})
