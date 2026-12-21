// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Ends HTTP downloads that stop sending (internal/idle). TCP keepalive does not catch a peer that
 * stays connected and sends nothing, and a download has no overall limit that fits a large file, so
 * without this one silent server blocks an install forever.
 *
 * {@link idleFetch} wraps a fetch (the global one, or netguard's) so that the wait for the response
 * and each read of its body may last at most the limit. It plugs into Effect's HttpClient through
 * FetchHttpClient.Fetch, as netguard's does.
 */
import { Config, Data, Effect } from "effect"

/** How long a download may go without a byte. */
export const DEFAULT_TIMEOUT_MS = 60_000

/**
 * strconv.Atoi: an optional sign and decimal digits, within int64. Config.Int would also take "1.0"
 * and "1e3", which Go refuses (and so falls back to the default).
 */
const atoi = (s: string): number | undefined => {
  if (!/^[+-]?[0-9]+$/.test(s)) return undefined
  const n = BigInt(s)
  return n >= -(1n << 63n) && n < 1n << 63n ? Number(n) : undefined
}

/** The limit in force: LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS when it is a positive whole number, or the default. */
export const timeout: Effect.Effect<number> = Config.String("LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS").pipe(
  Effect.map((raw) => {
    const ms = atoi(raw)
    return ms !== undefined && ms > 0 ? ms : DEFAULT_TIMEOUT_MS
  }),
  Effect.orElseSucceed(() => DEFAULT_TIMEOUT_MS)
)

/** time.Duration.String for whole milliseconds: "100ms", "1.5s", "1m0s", "1h0m0s". */
export const formatDuration = (ms: number): string => {
  if (ms === 0) return "0s"
  if (ms < 1000) return `${ms}ms`
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const s = (ms % 60_000) / 1000
  const secs = `${Number.isInteger(s) ? s : String(Number(s.toFixed(3)))}s`
  if (h > 0) return `${h}h${m}m${secs}`
  if (m > 0) return `${m}m${secs}`
  return secs
}

/** A server stopped sending. It is a network timeout, and so retryable. */
export class IdleTimeoutError extends Data.TaggedError("IdleTimeoutError")<{ readonly afterMs: number }> {
  /** As Go's net.Error: a timeout, and temporary. */
  readonly timeout = true
  readonly temporary = true
  override get message() {
    return `the server sent nothing for ${formatDuration(this.afterMs)}`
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
 * cancel. Cancelling the body ends the request as usual.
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
