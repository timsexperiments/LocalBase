// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/video convert.go (no Go tests of its own; the gateway's video e2e drives it with a real
// ffmpeg): the input check, the progress reader, and a conversion with a stand-in ffmpeg.
import { BunServices } from "@effect/platform-bun"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Converter, readProgress } from "../../src/video/convert.ts"
import { VideoError } from "../../src/video/errors.ts"
import type { Media } from "../../src/video/jobs.ts"

const enc = new TextEncoder()
const AVI = enc.encode("RIFF\0\0\0\0AVI LIST")
const media = (data = AVI): Media => ({ data, mimeType: "video/x-msvideo", format: "avi", fps: 16, frames: 33 })

let fakes = 0
/** A stand-in ffmpeg: prints the progress it is told to and writes its output (the last argument). */
const fakeFfmpeg = (dir: string, progress: string, output: string, exit: number | string = 0, sleep = 0) => {
  const path = join(dir, `ffmpeg-${++fakes}`)
  fs.writeFileSync(
    path,
    `#!/bin/sh
for a; do out="$a"; done
${sleep > 0 ? `sleep ${sleep}` : ""}
printf '${progress}'
printf '${output}' > "$out"
${typeof exit === "number" ? `exit ${exit}` : exit}
`,
    { mode: 0o755 }
  )
  return path
}

const convert = (exe: string, dir: string, m = media(), timeoutMs?: number) =>
  Effect.runPromise(
    Converter.make({ ensure: Effect.succeed(exe), timeoutMs }).pipe(
      Effect.flatMap((c) => c.prepare(m, dir, 1 << 20)),
      Effect.result,
      Effect.provide(BunServices.layer)
    )
  )

const MP4 = "\\000\\000\\000\\030ftypisom\\000\\000\\002\\000isomiso2"

test("readProgress needs progress=end and keeps the last frame count", () => {
  expect(readProgress([enc.encode("frame=1\nframe=33\nprogress=continue\nprogress=end\n")])).toBe(33)
  expect(readProgress([enc.encode("frame=3"), enc.encode("3\nprogress=end\n")])).toBe(33)
  expect(readProgress([enc.encode("progress=end\n")])).toBe(-1)
  expect((readProgress([enc.encode("frame=33\n")]) as VideoError).message).toBe("Video converter did not finish.")
  // a last line without its newline is not read
  expect((readProgress([enc.encode("frame=33\nprogress=end")]) as VideoError).message).toBe(
    "Video converter did not finish."
  )
  expect((readProgress([enc.encode("x".repeat(4097) + "\nprogress=end\n")]) as VideoError).message).toBe(
    "Invalid video converter progress."
  )
  expect(readProgress([enc.encode("x".repeat(4095) + "\nprogress=end\n")])).toBe(-1)
})

test("only a bounded AVI is converted, by an absolute ffmpeg", async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "lb-convert-"))
  const webm = await convert("/bin/false", dir, { ...media(), format: "webm" })
  expect(webm._tag === "Failure" && webm.failure.message).toBe("Video conversion requires a bounded AVI artifact.")
  const notAvi = await convert("/bin/false", dir, media(enc.encode("RIFF\0\0\0\0WEBP")))
  expect(notAvi._tag === "Failure" && notAvi.failure.message).toBe("Video conversion requires a bounded AVI artifact.")
  const relative = await convert("ffmpeg", dir)
  expect(relative._tag === "Failure" && relative.failure.message).toBe(
    "Video converter must use a managed absolute path."
  )
})

test("a conversion returns the MP4 and leaves no files behind", async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "lb-convert-"))
  const bin = fs.mkdtempSync(join(tmpdir(), "lb-ffmpeg-"))
  const got = await convert(fakeFfmpeg(bin, "frame=33\\nprogress=end\\n", MP4), dir)
  expect(got._tag).toBe("Success")
  if (got._tag === "Success") {
    expect(got.success.format).toBe("mp4")
    expect(got.success.mimeType).toBe("video/mp4")
    expect(got.success.frames).toBe(33)
    expect(new TextDecoder().decode(got.success.data.subarray(4, 8))).toBe("ftyp")
  }
  expect(fs.readdirSync(dir)).toEqual([])
})

test("a conversion that fails, misses frames, writes no MP4 or runs too long is refused", async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "lb-convert-"))
  const bin = fs.mkdtempSync(join(tmpdir(), "lb-ffmpeg-"))
  const failed = "Video conversion failed or produced incomplete frames."
  const cases: Array<[string, string]> = [
    [fakeFfmpeg(bin, "frame=32\\nprogress=end\\n", MP4), failed],
    [fakeFfmpeg(bin, "frame=33\\nprogress=end\\n", MP4, 1), failed],
    [fakeFfmpeg(bin, "frame=33\\n", MP4), failed],
    // killed by a signal (the OOM killer, say): Go's fixed message, not the platform's
    [fakeFfmpeg(bin, "frame=33\\nprogress=end\\n", MP4, "kill -KILL $$"), failed],
    [fakeFfmpeg(bin, "frame=33\\nprogress=end\\n", "short"), "Converted video exceeds its size limit or is empty."],
    [
      fakeFfmpeg(bin, "frame=33\\nprogress=end\\n", "\\000\\000\\000\\030moovisom\\000\\000\\002\\000isomiso2"),
      "Video converter returned an unexpected format."
    ]
  ]
  for (const [exe, message] of cases) {
    const got = await convert(exe, dir)
    expect(got._tag === "Failure" && got.failure.message).toBe(message)
  }
  const slow = await convert(fakeFfmpeg(bin, "frame=33\\nprogress=end\\n", MP4, 0, 5), dir, media(), 200)
  expect(slow._tag === "Failure" && slow.failure.message).toBe("Video conversion timed out.")
  expect(fs.readdirSync(dir)).toEqual([])
})
