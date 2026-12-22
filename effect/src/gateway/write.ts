// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Writes a handler's HttpServerResponse to the request's Recorder, whatever its body is made of. */
import { Effect, Stream } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { headersOf } from "./exchange.ts"
import { drainRefused } from "./httpx/limits.ts"
import type { Recorder } from "./httpx/recorder.ts"

/** The body of an answer, ready to write. */
type BodySource =
  | { readonly _tag: "none" }
  | { readonly _tag: "bytes"; readonly bytes: Uint8Array }
  | { readonly _tag: "web"; readonly stream: ReadableStream<Uint8Array> }
  | { readonly _tag: "effect"; readonly stream: Stream.Stream<Uint8Array, unknown> }

interface Answer {
  status: number
  source: BodySource
  contentType: string | undefined
  contentLength: number | undefined
}

/** The Set-Cookie lines of a response's cookies. */
const cookieHeaders = (response: HttpServerResponse.HttpServerResponse): Array<string> => {
  const web = HttpServerResponse.toWeb(HttpServerResponse.setBody(response, HttpServerResponse.empty().body))
  return web.headers.getSetCookie()
}

/** What a response holds; a raw web Response also sets its own headers on h. */
const answerFrom = (response: HttpServerResponse.HttpServerResponse, h: Headers): Answer => {
  const out: Answer = {
    status: response.status,
    source: { _tag: "none" },
    contentType: undefined,
    contentLength: undefined
  }
  const body = response.body
  switch (body._tag) {
    case "Uint8Array":
      out.source = { _tag: "bytes", bytes: body.body }
      out.contentType = body.contentType
      out.contentLength = body.body.length
      break
    case "Raw": {
      const raw = body.body
      if (raw instanceof Response) {
        out.status = raw.status
        raw.headers.forEach((v, k) => {
          if (k !== "set-cookie") h.set(k, v)
        })
        for (const c of raw.headers.getSetCookie()) h.append("set-cookie", c)
        if (raw.body !== null) out.source = { _tag: "web", stream: raw.body }
      } else if (raw instanceof ReadableStream) {
        out.source = { _tag: "web", stream: raw as ReadableStream<Uint8Array> }
      } else if (raw instanceof Uint8Array) {
        out.source = { _tag: "bytes", bytes: raw }
      } else if (typeof raw === "string") {
        out.source = { _tag: "bytes", bytes: new TextEncoder().encode(raw) }
      }
      out.contentType = body.contentType
      break
    }
    case "Stream":
      out.source = { _tag: "effect", stream: body.stream }
      out.contentType = body.contentType
      break
    case "FormData": {
      const web = new Response(body.formData)
      out.contentType = web.headers.get("content-type") ?? undefined
      if (web.body !== null) out.source = { _tag: "web", stream: web.body }
      break
    }
    case "Empty":
      break
  }
  return out
}

const writeWeb = (rec: Recorder, stream: ReadableStream<Uint8Array>): Effect.Effect<void> =>
  Effect.acquireUseRelease(
    Effect.sync(() => stream.getReader()),
    (reader) =>
      Effect.gen(function* () {
        for (;;) {
          const next = yield* Effect.promise(() =>
            reader.read().then(
              (r) => r,
              () => ({ done: true as const, value: undefined })
            )
          )
          if (next.done) return
          if ((yield* rec.write(next.value)).error !== undefined) return
          if ((yield* rec.flush()).error !== undefined) return
        }
      }),
    (reader) =>
      Effect.sync(() => {
        // Disconnect can interrupt a pending read without another write. Cancellation closes the
        // reader immediately, even if the producer cleans up asynchronously.
        void reader.cancel().catch(() => {})
        reader.releaseLock()
      })
  )

const writeBody = (rec: Recorder, source: BodySource): Effect.Effect<void> => {
  switch (source._tag) {
    case "none":
      return Effect.void
    case "bytes":
      return source.bytes.length > 0 ? Effect.asVoid(rec.write(source.bytes)) : Effect.void
    case "web":
      return writeWeb(rec, source.stream)
    case "effect":
      return Stream.runForEachWhile(source.stream, (chunk) =>
        Effect.gen(function* () {
          if ((yield* rec.write(chunk)).error !== undefined) return false
          return (yield* rec.flush()).error === undefined
        })
      ).pipe(Effect.ignore)
  }
}

export const writeResponse = (
  rec: Recorder,
  req: HttpServerRequest.HttpServerRequest,
  response: HttpServerResponse.HttpServerResponse
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const h = rec.headers()
    const { status, source, contentType, contentLength } = answerFrom(response, h)
    for (const [k, v] of Object.entries(response.headers)) h.set(k, v)
    if (response.cookies !== undefined) {
      for (const c of cookieHeaders(response)) h.append("set-cookie", c)
    }
    if (!h.has("content-type") && contentType !== undefined && contentType !== "") h.set("content-type", contentType)
    if (source._tag === "bytes" && !h.has("content-length") && contentLength !== undefined) {
      h.set("content-length", String(contentLength))
    }
    // A refusal reads what is left of a small body first, so the client reads the answer at a request boundary.
    if (status >= 400 && rec.body !== undefined && !rec.body.done && !rec.body.expired && !rec.timeoutAnswer) {
      const d = yield* drainRefused(headersOf(req), rec.body)
      if (d.close) h.set("Connection", "close")
    }
    rec.writeHeader(status)
    if (req.method === "HEAD" || status === 204 || status === 304) {
      if (source._tag === "web") yield* Effect.promise(() => source.stream.cancel().catch(() => {}))
      return
    }
    yield* writeBody(rec, source)
  })
