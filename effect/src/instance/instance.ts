// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The CLI's one client of the gateway that owns a root (internal/instance). It talks only to a
 * gateway that has proven it is that root's (service.verifiedOwnerState), sends the instance token
 * straight to it on localhttp's client (no proxy, no redirect), bounds what it reads, and gives a
 * call {@link DEFAULT_TIMEOUT_MS} unless the caller names its own limit ({@link CallOptions.timeoutMs}).
 * What a call means, and what to tell the user when it fails, stays with the caller.
 */
import { Data, Duration, Effect } from "effect"
import { marshal } from "../obs/json.ts"
import { goQuote } from "../termsafe/termsafe.ts"
import * as localhttp from "../localhttp/localhttp.ts"
import { healthURL, type Owner, type OwnerStateName } from "../root/lock.ts"
import type { Root } from "../root/root.ts"
import { verifiedOwnerState } from "../service/status.ts"

/**
 * The limit a call gets when its caller names none. It is not a ceiling: a limit the caller names in
 * {@link CallOptions.timeoutMs} stands, longer or shorter. (An Effect.timeout around the call can
 * only shorten it: Go's context deadline is the option here.)
 */
export const DEFAULT_TIMEOUT_MS = 10_000

/** The most of an answer a call reads: localhttp's, the one bound on what is read from a local gateway. */
export const MAX_ANSWER = localhttp.MAX_ANSWER

/** An answer larger than {@link MAX_ANSWER}. */
export class AnswerTooLargeError extends Data.TaggedError("AnswerTooLargeError")<{}> {
  override get message() {
    return "instance: the gateway's answer is larger than the most a call reads"
  }
}

/** A call that failed before a whole answer came: refused, reset, timed out. */
export class CallError extends Data.TaggedError("CallError")<{ readonly message: string; readonly cause: unknown }> {}

/** What the gateway sent back: its status and up to {@link MAX_ANSWER} of its body. */
export class Answer {
  constructor(
    readonly status: number,
    readonly body: Uint8Array
  ) {}

  /** The answer's JSON body. */
  decode(): unknown {
    return JSON.parse(new TextDecoder().decode(this.body))
  }
}

/** A query: each name and its values, encoded here (sorted by name), so a value can't change the URL. */
export type Query = Readonly<Record<string, ReadonlyArray<string>>>

/** url.QueryEscape: unreserved bytes kept, a space as `+`, everything else `%XX`. */
const queryEscape = (s: string): string => {
  let out = ""
  for (const b of new TextEncoder().encode(s)) {
    const c = String.fromCharCode(b)
    if (/[A-Za-z0-9\-_.~]/.test(c)) out += c
    else if (c === " ") out += "+"
    else out += "%" + b.toString(16).toUpperCase().padStart(2, "0")
  }
  return out
}

/** url.Values.Encode. */
export const encodeQuery = (q: Query): string =>
  Object.keys(q)
    .sort()
    .flatMap((k) => (q[k] ?? []).map((v) => `${queryEscape(k)}=${queryEscape(v)}`))
    .join("&")

/** A call's own limit (Go's context deadline), replacing {@link DEFAULT_TIMEOUT_MS}. */
export interface CallOptions {
  readonly timeoutMs?: number
}

/** Go's *url.Error text: the method as Go names it, the quoted URL, then the cause. */
const urlError = (method: string, target: string, text: string): string =>
  `${method.charAt(0) + method.slice(1).toLowerCase()} ${goQuote(target)}: ${text}`

const DEADLINE = "context deadline exceeded"
const READING = "instance: reading the gateway's answer: "

const local = localhttp.makeFetch(0)

/** A client of one proven gateway. */
export class Client {
  constructor(
    /** Scheme, host and port, with no trailing slash. */
    readonly base: string,
    private readonly token: string,
    readonly owner: Owner
  ) {}

  /** Calls route with query, which is encoded here. */
  get(route: string, query?: Query, o: CallOptions = {}) {
    return this.call("GET", route, query, undefined, o)
  }

  /** Sends value as the JSON body of a call to route. */
  post(route: string, value: unknown, o: CallOptions = {}) {
    return this.call("POST", route, undefined, marshal(value), o)
  }

  private call(method: string, route: string, query: Query | undefined, body: string | undefined, o: CallOptions) {
    let target = this.base + route
    const encoded = query === undefined ? "" : encodeQuery(query)
    if (encoded !== "") target += "?" + encoded
    const headers: Record<string, string> = { "X-Localbase-Instance-Token": this.token }
    if (body !== undefined) headers["Content-Type"] = "application/json"
    const limit = o.timeoutMs ?? DEFAULT_TIMEOUT_MS
    // Whether the answer's head came: a failure after it is one reading the body, which Go wraps.
    let answered = false
    const failed = (text: string, cause: unknown) =>
      new CallError({ message: answered ? READING + text : urlError(method, target, text), cause })
    return Effect.tryPromise({
      try: async (signal) => {
        const res = await local(target, { method, headers, signal, ...(body !== undefined ? { body } : {}) })
        answered = true
        const parts: Array<Uint8Array> = []
        let n = 0
        if (res.body !== null) {
          const reader = res.body.getReader()
          for (;;) {
            const chunk = await reader.read()
            if (chunk.done) break
            n += chunk.value.length
            if (n > MAX_ANSWER) {
              await reader.cancel().catch(() => {})
              throw new AnswerTooLargeError()
            }
            parts.push(chunk.value)
          }
        }
        return new Answer(res.status, Buffer.concat(parts))
      },
      catch: (e) => (e instanceof AnswerTooLargeError ? e : failed(e instanceof Error ? e.message : String(e), e))
    }).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(limit),
        orElse: () => Effect.fail(failed(DEADLINE, undefined))
      }),
      Effect.withSpan("instance.call", { attributes: { method, route } })
    )
  }
}

/** What dial found: a client only when the state is "active". */
export interface Dialed {
  readonly client: Client | undefined
  readonly state: OwnerStateName
  readonly detail: string
}

/**
 * Proves the gateway that owns r and returns a client for it. state and detail are
 * verifiedOwnerState's: the client is undefined unless state is "active", so nothing is ever sent to
 * a gateway that hasn't proven it is r's.
 */
export const dial = Effect.fn("instance.dial")(function* (r: Root) {
  const { state, owner, detail } = yield* verifiedOwnerState(r)
  if (state !== "active" || owner === undefined) return { client: undefined, state, detail } satisfies Dialed
  const base = healthURL(owner).replace(/\/health$/, "")
  return { client: new Client(base, owner.instanceToken, owner), state, detail } satisfies Dialed
})
