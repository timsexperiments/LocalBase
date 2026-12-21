// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `logs` (cmd/localbase/logs.go): the structured operational log, or the audit log. */
import { Data, Effect } from "effect"
import { Writable } from "node:stream"
import { inputf, type Writer } from "../cli/cli.ts"
import { rawJSON } from "../obs/json.ts"
import { type Filters, follow, human, snapshot } from "../obs/read.ts"
import * as root from "../root/root.ts"
import { parseRFC3339 } from "../usage/usage.ts"
import type { Cmd } from "./common.ts"
import { stopsCleanlyOnSignal } from "./signals.ts"

/** A line of logs --follow --json that stdout refused (Go returns os.Stdout.Write's error). */
export class StdoutWriteError extends Data.TaggedError("StdoutWriteError")<{ readonly cause: unknown }> {
  override get message(): string {
    const c = this.cause
    const code = typeof c === "object" && c !== null && "code" in c ? c.code : undefined
    return `write /dev/stdout: ${code === "EPIPE" ? "broken pipe" : c instanceof Error ? c.message : String(c)}`
  }
}

/**
 * Writes a chunk and waits for the writer to take it, failing if it refuses: a closed pipe ends a
 * follow as it does in Go. A plain Writer (a test's) only fails if write throws.
 */
export const writeOut = (w: Writer, chunk: string): Effect.Effect<void, StdoutWriteError> =>
  w instanceof Writable
    ? Effect.callback<void, StdoutWriteError>((resume) => {
        // The error comes to the callback, and after it as an "error" event that must not crash the
        // process: the listener stays for that event when the write failed.
        const ignore = () => {}
        w.once("error", ignore)
        w.write(chunk, (err) => {
          if (err === null || err === undefined) {
            w.off("error", ignore)
            resume(Effect.void)
          } else resume(Effect.fail(new StdoutWriteError({ cause: err })))
        })
      })
    : Effect.try({ try: () => void w.write(chunk), catch: (cause) => new StdoutWriteError({ cause }) })

/**
 * JSON text without insignificant whitespace: what encoding/json does to a json.RawMessage it
 * marshals, so a stored line written with spaces reads as Go's does.
 */
export const compactJSON = (text: string): string => {
  let out = ""
  let inString = false
  let escaped = false
  for (const ch of text) {
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") continue
    if (ch === '"') inString = true
    out += ch
  }
  return out
}

const REQUEST_ID_FLAG_RE = /^[A-Za-z0-9._:-]{1,128}$/
const LEVELS = ["debug", "info", "warn", "error"]
const RUNTIMES = ["gateway", "llm", "stt", "tts", "image", "video", "service", "cli"]

export const logsCommand = (): Cmd => ({
  name: "logs",
  summary: "Read structured LocalBase operational logs",
  examples: ["local-base logs --level error", "local-base logs --follow --runtime llm"],
  options: [
    { name: "follow", bool: true, help: "Continue streaming new events" },
    { name: "limit", value: "<count>", help: "Maximum snapshot events (default 200, max 5000)" },
    { name: "since", value: "<ISO-8601>", help: "Include events at or after this timestamp" },
    { name: "level", value: "<debug|info|warn|error>", help: "Filter by severity" },
    { name: "runtime", value: "<gateway|llm|stt|tts|image|service|cli>", help: "Filter by runtime" },
    { name: "request-id", value: "<id>", help: "Filter by request ID" },
    { name: "audit", bool: true, help: "Read the audit log: who changed what, kept apart from everything else" }
  ],
  run: (c) =>
    Effect.gen(function* () {
      let limit = 200
      const n = yield* c.int("limit").pipe(Effect.mapError(() => inputf("limit: must be an integer from 1 to 5000")))
      if (n !== undefined) {
        if (n < 1 || n > 5000) return yield* inputf("limit: must be an integer from 1 to 5000")
        limit = n
      }
      let since: Date | undefined
      const s = c.string("since")
      if (s !== "") {
        since = parseRFC3339(s)
        if (since === undefined) return yield* inputf("since: Invalid ISO datetime")
      }
      const level = c.string("level")
      if (level !== "" && !LEVELS.includes(level)) {
        return yield* inputf(`level: Invalid option: expected one of "debug"|"info"|"warn"|"error"`)
      }
      const runtime = c.string("runtime")
      if (runtime !== "" && !RUNTIMES.includes(runtime)) {
        return yield* inputf(
          `runtime: Invalid option: expected one of "gateway"|"llm"|"stt"|"tts"|"image"|"video"|"service"|"cli"`
        )
      }
      const requestId = c.string("request-id")
      if (requestId !== "" && !REQUEST_ID_FLAG_RE.test(requestId)) return yield* inputf("requestId: Invalid string")
      const audit = c.bool("audit")
      if (audit && c.bool("follow")) return yield* inputf("audit: can't be used with --follow")
      const f: Filters = {
        audit,
        since,
        level: level === "" ? undefined : level,
        runtime: runtime === "" ? undefined : runtime,
        requestId: requestId === "" ? undefined : requestId
      }
      const r = yield* root.open(yield* root.resolve(c.global.root))
      if (!c.bool("follow")) {
        const events = yield* snapshot(r.dir, f, limit)
        const raw: Array<unknown> = []
        for (const e of events) {
          raw.push(rawJSON(compactJSON(e.raw)))
          if (!c.global.json) c.info`${human(e)}`
        }
        return { events: raw }
      }
      c.streaming()
      // SIGINT or SIGTERM ends the follow, and the command, cleanly.
      stopsCleanlyOnSignal()
      yield* follow(r.dir, f, (e) =>
        c.global.json ? writeOut(c.stdout, e.raw + "\n") : Effect.sync(() => c.info`${human(e)}`)
      )
      return undefined
    })
})
