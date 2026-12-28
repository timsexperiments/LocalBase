// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, test } from "bun:test"
import { type Client, connect, evaluate, type Json } from "./cdp.ts"
import { Tab } from "./pages/tab.ts"

type Command = { readonly id: number; readonly method: string; readonly params: Json; readonly sessionId?: string }

/** Answers each command with what answer returns, or not at all when that is undefined. */
const startBrowser = (answer: (command: Command) => object | undefined) => {
  const received: Array<Command> = []
  let page: Bun.ServerWebSocket<undefined> | undefined
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, server) => (server.upgrade(request) ? undefined : new Response(null, { status: 404 })),
    websocket: {
      open: (socket) => void (page = socket),
      message: (socket, data) => {
        const command = JSON.parse(String(data)) as Command
        received.push(command)
        const given = answer(command)
        if (given !== undefined) socket.send(JSON.stringify({ id: command.id, ...given }))
      }
    }
  })
  return {
    url: `ws://127.0.0.1:${server.port}`,
    received,
    say: (message: object) => page!.send(JSON.stringify(message)),
    hangUp: () => page!.close(),
    stop: () => server.stop(true)
  }
}

const opened: Array<{ readonly client: Client; readonly stop: () => Promise<void> }> = []
const open = async (answer: (command: Command) => object | undefined, timeoutMs?: number) => {
  const browser = startBrowser(answer)
  const client = await connect(browser.url, timeoutMs)
  opened.push({ client, stop: browser.stop })
  return { ...browser, ...client }
}
afterEach(async () => {
  for (const { client, stop } of opened.splice(0)) {
    client.close()
    await stop()
  }
})

describe("commands", () => {
  test("each gets its own answer, whatever order they come in", async () => {
    const browser = await open(({ id, params }) => {
      if (id === 1) return undefined
      setTimeout(() => browser.say({ id: 1, result: "first" }))
      return { result: params.expression }
    })
    const both = [browser.send("Page.enable"), browser.send("Runtime.evaluate", { expression: "second" })]
    expect(await Promise.all(both)).toEqual(["first", "second"])
  })

  test("a session is named only when there is one", async () => {
    const { send, received } = await open(() => ({ result: {} }))
    await send("Page.enable")
    await send("Page.navigate", { url: "about:blank" }, "S1")
    expect(received).toEqual([
      { id: 1, method: "Page.enable", params: {} },
      { id: 2, method: "Page.navigate", params: { url: "about:blank" }, sessionId: "S1" }
    ])
  })

  test("a refused one fails with Chrome's words", async () => {
    const { send } = await open(() => ({ error: { message: "Cannot navigate" } }))
    await expect(send("Page.navigate")).rejects.toThrow("Page.navigate: Cannot navigate")
  })

  test("one with no answer fails in time", async () => {
    const { send } = await open(() => undefined, 50)
    await expect(send("Page.enable")).rejects.toThrow("no answer in 0.05 s")
  })

  test("a lost connection fails those waiting and every later one", async () => {
    const { send, hangUp } = await open(() => undefined)
    const waiting = send("Page.enable")
    hangUp()
    await expect(waiting).rejects.toThrow("the connection to Chrome closed")
    await expect(send("Page.enable")).rejects.toThrow("the connection to Chrome closed")
  })
})

test("a dialog nobody expected is answered, and fails only the check that opened it", async () => {
  let waiting = 0
  const browser = await open(({ id, method }) => {
    if (method === "Page.navigate") {
      waiting = id
      const params = { type: "beforeunload", message: "" }
      browser.say({ method: "Page.javascriptDialogOpening", sessionId: "s", params })
      return undefined
    }
    if (method === "Page.handleJavaScriptDialog") browser.say({ id: waiting, result: {} })
    return { result: { result: { value: 1 } } }
  })
  const tab = new Tab(browser, "s", "c", "http://x", "")
  await expect(tab.open("/next")).rejects.toThrow("the page opened a dialog: beforeunload")
  expect(await tab.evaluate("1")).toBe(1)
  expect(browser.received.find((c) => c.method === "Page.handleJavaScriptDialog")?.params).toEqual({ accept: true })
})

test("events reach a handler until it stops listening", async () => {
  const { send, say, onEvent } = await open(() => ({ result: {} }))
  const seen: Array<string> = []
  const stop = onEvent(({ method }) => void seen.push(method))
  say({ method: "Page.loadEventFired" })
  await send("Page.enable")
  stop()
  say({ method: "Page.frameNavigated" })
  await send("Page.enable")
  expect(seen).toEqual(["Page.loadEventFired"])
})

test("a browser that is not there is a failure that names it", async () => {
  const { url, stop } = startBrowser(() => undefined)
  await stop()
  await expect(connect(url)).rejects.toThrow(`could not connect to Chrome at ${url}`)
})

test.each([
  [{ result: { value: 42 } }, 42],
  [
    { exceptionDetails: { text: "Uncaught", exception: { description: "TypeError: x is null" } } },
    "TypeError: x is null"
  ],
  [{ exceptionDetails: { text: "Uncaught" } }, "Uncaught"]
])("evaluate turns %j into its value or its exception", async (result, expected) => {
  const { send } = await open(() => ({ result }))
  const value = evaluate(send, "x.y").catch((error: Error) => error.message.replace("in the page: ", ""))
  expect(await value).toBe(expected)
})
