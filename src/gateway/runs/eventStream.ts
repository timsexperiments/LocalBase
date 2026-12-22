// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A run's events over SSE: what a page missed, then what happens, until the run ends. */
import { Deferred, Effect, Queue, Stream } from "effect"
import { type HttpServerRequest, HttpServerResponse } from "effect/http"
import type { Run, RunEvent } from "./run.ts"

const encoder = new TextEncoder()

/** Where a stream resumes: Last-Event-ID, or else ?after=, or the start. undefined: not a cursor. */
export const eventCursor = (req: HttpServerRequest.HttpServerRequest): number | undefined => {
  let raw = req.headers["last-event-id"] ?? ""
  if (raw === "") {
    const q = req.url.indexOf("?")
    raw = q < 0 ? "" : (new URLSearchParams(req.url.slice(q + 1)).get("after") ?? "")
  }
  if (raw === "") return 0
  const cursor = Number(raw)
  return /^\d+$/.test(raw) && Number.isSafeInteger(cursor) ? cursor : undefined
}

const format = (e: RunEvent): string => `id: ${e.id}\nevent: ${e.name}\ndata: ${e.data}\n\n`

/**
 * The event buffer did not survive the restart, and a resuming page's last id may be past the last
 * checkpoint: whatever it sends, it gets the snapshot and end, numbered after the checkpointed events.
 */
const restoredEvents = (r: Run): string =>
  format({ id: r.events + 1, name: "snapshot", data: JSON.stringify(r.view(true)) }) +
  format({ id: r.events + 2, name: "end", data: JSON.stringify(r.view(false)) })

export interface Following {
  /** The id of the last event the page has. */
  readonly after: number
  /** How often a quiet stream says it is alive (ms). */
  readonly ping: number
  /** Done when the gateway stops, which ends the stream. */
  readonly quit: Deferred.Deferred<void>
}

const followEvents = (r: Run, o: Following, send: (text: string) => Effect.Effect<unknown>): Effect.Effect<void> =>
  Effect.gen(function* () {
    yield* send(": connected\n\n")
    let cursor = o.after
    let nextPing = Date.now() + o.ping
    for (;;) {
      const { pending, notify, ended, total } = r.eventsAfter(cursor)
      const last = pending[pending.length - 1]
      if (last !== undefined) {
        yield* send(pending.map(format).join(""))
        cursor = last.id
      }
      if (ended && cursor >= total) return
      const woke = yield* Effect.raceAll([
        Effect.as(Deferred.await(notify), "event"),
        Effect.as(Effect.sleep(Math.max(0, nextPing - Date.now())), "ping"),
        Effect.as(Deferred.await(o.quit), "quit")
      ])
      if (woke === "quit") return
      if (woke === "ping") {
        nextPing = Date.now() + o.ping
        yield* send(": ping\n\n")
      }
    }
  })

export const eventStream = (r: Run, o: Following): HttpServerResponse.HttpServerResponse => {
  const stream = Stream.callback<Uint8Array>((queue) => {
    const send = (text: string) => Queue.offer(queue, encoder.encode(text))
    const events = r.restored ? send(restoredEvents(r)) : followEvents(r, o, send)
    return Effect.andThen(events, Queue.end(queue))
  })
  return HttpServerResponse.stream(stream, {
    status: 200,
    headers: { "cache-control": "no-store, no-transform", "x-accel-buffering": "no" },
    contentType: "text/event-stream; charset=utf-8"
  })
}
