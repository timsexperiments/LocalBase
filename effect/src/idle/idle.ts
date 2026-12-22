// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Ends HTTP downloads that stop sending. TCP keepalive does not catch a peer that stays connected
 * and sends nothing, and a download has no overall limit that fits a large file.
 */
import { Config, Data, Effect } from "effect"

/** How long a download may go without a byte. */
export const DEFAULT_TIMEOUT_MS = 60_000

/** The limit in force: LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS when it is a positive whole number, or the default. */
export const timeout: Effect.Effect<number> = Config.Int("LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS").pipe(
  Effect.map((ms) => (ms > 0 ? ms : DEFAULT_TIMEOUT_MS)),
  Effect.orElseSucceed(() => DEFAULT_TIMEOUT_MS)
)

/** A server stopped sending. */
export class IdleTimeoutError extends Data.TaggedError("IdleTimeoutError")<{ readonly afterMs: number }> {
  override get message() {
    return `the server sent nothing for ${this.afterMs}ms`
  }
}

/** Whether an error, or anything in its cause chain, is a stall. */
export const isStall = (err: unknown): boolean => {
  for (let e: unknown = err, i = 0; e !== undefined && e !== null && i < 16; i++) {
    if (e instanceof IdleTimeoutError) return true
    e = typeof e === "object" && "cause" in e ? e.cause : undefined
  }
  return false
}

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/**
 * A fetch with the limit applied to the wait for the response and to each read of its body. Only
 * silence counts: time spent handling what arrived does not. A cancel by the caller's signal stays a
 * cancel.
 */
export const idleFetch = (base: Fetch, limitMs: number): typeof globalThis.fetch => {
  const guarded = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const controller = new AbortController()
    const outer = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const forward = () => controller.abort(outer?.reason)
    if (outer) {
      if (outer.aborted) forward()
      else outer.addEventListener("abort", forward, { once: true })
    }
    let stalled: IdleTimeoutError | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let rejectStall: ((e: IdleTimeoutError) => void) | undefined
    const arm = () => {
      timer = setTimeout(() => {
        stalled = new IdleTimeoutError({ afterMs: limitMs })
        controller.abort(stalled)
        rejectStall?.(stalled)
      }, limitMs)
    }
    const disarm = () => clearTimeout(timer)
    /** Races p with the timer, preferring the stall over the abort it produced. */
    const watched = async <A>(p: Promise<A>): Promise<A> => {
      arm()
      const stall = new Promise<never>((_, reject) => (rejectStall = reject))
      try {
        return await Promise.race([p, stall])
      } catch (e) {
        throw stalled ?? e
      } finally {
        disarm()
        rejectStall = undefined
        stall.catch(() => {})
      }
    }
    const done = () => outer?.removeEventListener("abort", forward)
    let res: Response
    try {
      res = await watched(base(input, { ...init, signal: controller.signal }))
    } catch (e) {
      done()
      throw e
    }
    if (res.body === null) {
      done()
      return res
    }
    const reader = res.body.getReader()
    const body = new ReadableStream<Uint8Array>({
      pull: async (c) => {
        try {
          const chunk = await watched(reader.read())
          if (chunk.done) {
            done()
            c.close()
          } else c.enqueue(chunk.value)
        } catch (e) {
          done()
          reader.cancel(e).catch(() => {})
          throw e
        }
      },
      cancel: async (reason) => {
        disarm()
        done()
        await reader.cancel(reason)
      }
    })
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers })
  }
  return Object.assign(guarded, { preconnect: () => {} }) as typeof globalThis.fetch
}
