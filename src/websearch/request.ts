// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Requests that say nothing of who sends them: no cookies, no referrer, and a name that many could use. */
import { Data, Effect } from "effect"

export type Fetch = (url: URL, init: RequestInit) => Promise<Response>

/** Also the name robots.txt rules are read for. */
export const AGENT = "web-page-reader"

/** The request failed: no connection, a refused address, or an answer that broke off. */
export class NoAnswer extends Data.TaggedError("NoAnswer")<{ readonly cause: unknown }> {}

/** Sends one request, which ends when the fiber does. Redirects are the caller's. */
export const send = (fetch: Fetch, url: URL, init: RequestInit = {}, agent = AGENT) =>
  Effect.tryPromise({
    try: (signal) =>
      fetch(url, {
        ...init,
        redirect: "manual",
        signal,
        headers: { Accept: "*/*", ...init.headers, "Accept-Encoding": "identity", "User-Agent": agent }
      }),
    catch: (cause) => new NoAnswer({ cause })
  })

/** The first limit bytes of an answer, and whether there were more. The rest is never asked for. */
export const firstBytes = (res: Response, limit: number) =>
  Effect.acquireUseRelease(
    Effect.sync(() => res.body?.getReader()),
    (reader) =>
      Effect.gen(function* () {
        const chunks: Array<Uint8Array> = []
        let size = 0
        while (reader !== undefined && size <= limit) {
          const { done, value } = yield* Effect.tryPromise({
            try: () => reader.read(),
            catch: (cause) => new NoAnswer({ cause })
          })
          if (done) break
          chunks.push(value)
          size += value.byteLength
        }
        const bytes: Uint8Array = Buffer.concat(chunks).subarray(0, limit)
        return { bytes, cut: size > limit }
      }),
    (reader) => Effect.promise(async () => void reader?.cancel().catch(() => {}))
  )

/** Lets go of an answer nobody reads. */
export const drop = (res: Response) => Effect.sync(() => void res.body?.cancel().catch(() => {}))
