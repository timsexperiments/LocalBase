// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A small Chrome DevTools Protocol client. */

// The protocol's payloads are untyped JSON, and each check reads only a few fields of them.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any

interface Message {
  readonly id?: number
  readonly result?: Json
  readonly error?: { readonly message: string }
  readonly method?: string
  readonly params?: Json
  readonly sessionId?: string
}

export type Event = Message & { readonly method: string }
export type Send = (method: string, params?: object, sessionId?: string) => Promise<Json>

export interface Client {
  readonly send: Send
  /** Calls handler for every event, until the returned function is called. */
  readonly onEvent: (handler: (event: Event) => void) => () => void
  readonly close: () => void
}

/** Connects to a page's or the browser's DevTools socket. A lost connection fails every later command. */
export const connect = async (url: string, timeoutMs = 30_000): Promise<Client> => {
  const socket = new WebSocket(url)
  await new Promise<void>((resolve, reject) => {
    const fail = (why: string) => {
      clearTimeout(timer)
      socket.close()
      reject(new Error(`could not connect to Chrome at ${url}: ${why}`))
    }
    const timer = setTimeout(() => fail(`no answer in ${timeoutMs / 1000} s`), timeoutMs)
    socket.addEventListener("open", () => {
      clearTimeout(timer)
      resolve()
    })
    socket.addEventListener("error", () => fail("the connection failed"))
  })
  const waiting = new Map<number, (answer: Message) => void>()
  const handlers = new Set<(event: Event) => void>()
  let lastId = 0
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data)) as Message
    if (message.id !== undefined) waiting.get(message.id)?.(message)
    else if (message.method !== undefined) for (const handler of handlers) handler(message as Event)
  })
  socket.addEventListener("close", () => {
    for (const settle of [...waiting.values()]) settle({ error: { message: "the connection to Chrome closed" } })
  })
  return {
    send: (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        const id = ++lastId
        const settle = ({ result, error }: Message) => {
          clearTimeout(timer)
          waiting.delete(id)
          if (error) reject(new Error(`${method}: ${error.message}`))
          else resolve(result)
        }
        const timer = setTimeout(() => settle({ error: { message: `no answer in ${timeoutMs / 1000} s` } }), timeoutMs)
        waiting.set(id, settle)
        if (socket.readyState !== WebSocket.OPEN)
          return settle({ error: { message: "the connection to Chrome closed" } })
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
      }),
    onEvent: (handler) => {
      handlers.add(handler)
      return () => void handlers.delete(handler)
    },
    close: () => socket.close()
  }
}

/** Runs an expression in the page, waits for a promise it returns, and gives back its value. */
export const evaluate = async (
  send: Send,
  expression: string,
  sessionId?: string,
  userGesture = false
): Promise<Json> => {
  const params = { expression, awaitPromise: true, returnByValue: true, userGesture }
  const { result, exceptionDetails } = await send("Runtime.evaluate", params, sessionId)
  if (exceptionDetails) {
    throw new Error(`in the page: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`.slice(0, 400))
  }
  return result.value
}
