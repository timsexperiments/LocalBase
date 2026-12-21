// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The AVI to MP4 converter (internal/video/convert.go, TS video-converter.ts): only the private AVI
 * the backend produced is converted, by the pinned ffmpeg, with a fixed command, a 120 s deadline,
 * bounded output, and a frame count that must match.
 */
import { Context, Effect, Exit, Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import * as fs from "node:fs"
import { isAbsolute, join } from "node:path"
import { fromUnknown, VideoError, videoError } from "./errors.ts"
import type { Media } from "./jobs.ts"

export const CONVERSION_TIMEOUT_MS = 120_000
export const DIAGNOSTIC_BYTES = 4096

const PROGRESS_FRAME = /^frame=\d+$/
const NL = 0x0a
const latin1 = new TextDecoder("latin1")

/**
 * Reads ffmpeg's -progress output (readProgress): the last frame=N, and progress=end, which must
 * arrive. A line longer than DIAGNOSTIC_BYTES fails the read; the rest is still drained.
 */
export class ProgressReader {
  private line: Array<Uint8Array> = []
  private lineBytes = 0
  private frames = -1
  private ended = false
  private invalid = false

  push(chunk: Uint8Array): void {
    let start = 0
    while (start < chunk.length && !this.invalid) {
      const nl = chunk.indexOf(NL, start)
      const end = nl < 0 ? chunk.length : nl + 1
      this.line.push(chunk.subarray(start, end))
      this.lineBytes += end - start
      start = end
      if (this.lineBytes > DIAGNOSTIC_BYTES) {
        this.invalid = true
        this.line = []
        return
      }
      if (nl >= 0) this.complete()
    }
  }

  private complete(): void {
    const bytes = new Uint8Array(this.lineBytes)
    let at = 0
    for (const part of this.line) {
      bytes.set(part, at)
      at += part.length
    }
    this.line = []
    this.lineBytes = 0
    const l = latin1.decode(bytes).trim()
    if (PROGRESS_FRAME.test(l)) {
      const n = Number(l.slice(6))
      this.frames = Number.isSafeInteger(n) ? n : Number.MAX_SAFE_INTEGER
    }
    if (l === "progress=end") this.ended = true
  }

  /** At EOF: the frame count, or the error. A last line without its newline is not read. */
  end(): number | VideoError {
    if (this.invalid) return videoError("Invalid video converter progress.")
    if (!this.ended) return videoError("Video converter did not finish.")
    return this.frames
  }
}

/** Reads a whole progress output given as chunks. */
export const readProgress = (chunks: Iterable<Uint8Array>): number | VideoError => {
  const r = new ProgressReader()
  for (const c of chunks) r.push(c)
  return r.end()
}

/** ffmpeg's fixed command line for one conversion. */
export const ffmpegArgs = (input: string, output: string, maxBytes: number): Array<string> => [
  "-nostdin",
  "-hide_banner",
  "-loglevel",
  "error",
  "-nostats",
  "-y",
  "-progress",
  "pipe:1",
  "-filter_threads",
  "2",
  "-filter_complex_threads",
  "2",
  "-protocol_whitelist",
  "file",
  "-threads",
  "2",
  "-f",
  "avi",
  "-i",
  input,
  "-map",
  "0:v:0",
  "-map",
  "0:a:0?",
  "-map_metadata",
  "-1",
  "-map_chapters",
  "-1",
  "-c:v",
  "libx264",
  "-threads:v",
  "2",
  // Convert samples as well as marking the range; MJPEG may be full-range.
  "-vf",
  "scale=out_range=tv",
  "-color_range",
  "tv",
  "-pix_fmt",
  "yuv420p",
  "-preset",
  "veryfast",
  "-crf",
  "23",
  "-c:a",
  "aac",
  "-threads:a",
  "2",
  "-b:a",
  "128k",
  "-movflags",
  "+faststart",
  "-fs",
  String(maxBytes),
  "-protocol_whitelist",
  "file",
  "-f",
  "mp4",
  output
]

const ascii = (b: Uint8Array, at: number, s: string) => {
  if (b.length < at + s.length) return false
  for (let i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false
  return true
}

const fsTry = <A>(f: () => A): Effect.Effect<A, VideoError> => Effect.try({ try: f, catch: fromUnknown })

/** Writes a new file only its owner can read (O_EXCL, 0600). */
const writePrivate = (path: string, b: Uint8Array) =>
  fsTry(() => {
    const fd = fs.openSync(path, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
    try {
      fs.writeSync(fd, b)
    } finally {
      fs.closeSync(fd)
    }
  })

export interface ConverterOptions {
  /** Returns the pinned ffmpeg's absolute path, installing it once. */
  readonly ensure: Effect.Effect<string, Error>
  /** Overrides the deadline (tests). */
  readonly timeoutMs?: number | undefined
}

/** Prepares artifacts with the managed ffmpeg. */
export class Converter {
  private constructor(
    private readonly o: ConverterOptions,
    private readonly context: Context.Context<ChildProcessSpawner.ChildProcessSpawner>
  ) {}

  static make(o: ConverterOptions): Effect.Effect<Converter, never, ChildProcessSpawner.ChildProcessSpawner> {
    return Effect.map(Effect.context<ChildProcessSpawner.ChildProcessSpawner>(), (ctx) => new Converter(o, ctx))
  }

  /** Converts media to MP4 (Options.prepare). Interrupting it kills ffmpeg's process group. */
  prepare(media: Media, dir: string, maxBytes: number): Effect.Effect<Media, Error> {
    const b = media.data
    if (
      media.format !== "avi" ||
      b.length < 12 ||
      b.length > maxBytes ||
      !ascii(b, 0, "RIFF") ||
      !ascii(b, 8, "AVI ")
    ) {
      return Effect.fail(videoError("Video conversion requires a bounded AVI artifact."))
    }
    const timeout = this.o.timeoutMs !== undefined && this.o.timeoutMs > 0 ? this.o.timeoutMs : CONVERSION_TIMEOUT_MS
    return this.convert(media, dir, maxBytes).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(videoError("Video conversion timed out.")) }),
      Effect.provideContext(this.context),
      Effect.withSpan("video.convert")
    )
  }

  private convert(
    media: Media,
    dir: string,
    maxBytes: number
  ): Effect.Effect<Media, Error, ChildProcessSpawner.ChildProcessSpawner | Scope.Scope> {
    const o = this.o
    return Effect.gen(function* () {
      const exe = yield* o.ensure
      if (!isAbsolute(exe)) return yield* videoError("Video converter must use a managed absolute path.")
      const tmp = yield* Effect.acquireRelease(
        fsTry(() => fs.mkdtempSync(join(dir, "convert-"))),
        (tmp) => Effect.sync(() => fs.rmSync(tmp, { recursive: true, force: true }))
      )
      yield* fsTry(() => fs.chmodSync(tmp, 0o700)).pipe(Effect.ignore)
      const input = join(tmp, "input.avi")
      const output = join(tmp, "output.mp4")
      yield* writePrivate(input, media.data)
      yield* writePrivate(output, new Uint8Array())

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      // Native diagnostics can contain media data: drained, never kept or logged.
      const handle = yield* spawner
        .spawn(
          ChildProcess.make(exe, ffmpegArgs(input, output, maxBytes), {
            cwd: tmp,
            detached: true,
            stdin: "ignore",
            stderr: "ignore",
            killSignal: "SIGKILL"
          })
        )
        .pipe(Effect.mapError(fromUnknown))
      const progress = new ProgressReader()
      // As in Go, a progress read error or a failed wait (ffmpeg killed by a signal included) ends in
      // the fixed message below, never the platform's text.
      const read = yield* handle.stdout.pipe(
        Stream.runForEach((chunk) => Effect.sync(() => progress.push(chunk))),
        Effect.map(() => progress.end()),
        Effect.exit
      )
      const code = yield* Effect.exit(handle.exitCode)
      const failed =
        Exit.isFailure(read) || read.value instanceof VideoError || Exit.isFailure(code) || code.value !== 0
      if (failed || read.value !== media.frames) {
        return yield* videoError("Video conversion failed or produced incomplete frames.")
      }
      const info = yield* fsTry(() => fs.statSync(output)).pipe(Effect.option)
      if (info._tag === "None" || !info.value.isFile() || info.value.size < 24 || info.value.size >= maxBytes) {
        return yield* videoError("Converted video exceeds its size limit or is empty.")
      }
      const data = yield* fsTry(() => new Uint8Array(fs.readFileSync(output)))
      if (data.length !== info.value.size) return yield* videoError("Converted video changed while being read.")
      if (!ascii(data, 4, "ftyp")) return yield* videoError("Video converter returned an unexpected format.")
      return { data, mimeType: "video/mp4", format: "mp4", fps: media.fps, frames: media.frames } satisfies Media
    })
  }
}
