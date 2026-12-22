// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A stand-in ffmpeg, and media a converter takes. */
import * as fs from "node:fs"
import { join } from "node:path"
import type { Media } from "../../src/video/jobs.ts"
import { tempDir } from "../tempDirs.ts"

export const AVI = new TextEncoder().encode("RIFF\0\0\0\0AVI LIST")

export const media = (over: Partial<Media> = {}): Media => ({
  ...{ data: AVI, mimeType: "video/x-msvideo", format: "avi", fps: 16, frames: 33 },
  ...over
})

const octal = (bytes: string) => [...Buffer.from(bytes, "latin1")].map((b) => `\\${b.toString(8).padStart(3, "0")}`)

export const MP4 = "\0\0\0\x18ftypisom\0\0\x02\0isomiso2"

/** An ffmpeg that prints this progress, writes this output, then runs this last command. */
export const fakeFfmpeg = ({ progress = "frame=33\nprogress=end\n", output = MP4, end = "exit 0", sleep = 0 }) => {
  const path = join(tempDir(), "ffmpeg")
  const script = [
    "#!/bin/sh",
    'for a; do out="$a"; done',
    `sleep ${sleep}`,
    `printf '${octal(progress).join("")}'`,
    `printf '${octal(output).join("")}' > "$out"`,
    end
  ]
  fs.writeFileSync(path, script.join("\n"), { mode: 0o755 })
  return path
}
