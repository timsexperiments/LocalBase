// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A browser tab, driven by what the page shows rather than by timers. */
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { type Client, connect, evaluate, type Json } from "../cdp.ts"

export const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 90)

const KEY_CODES = { Tab: 9, Enter: 13, Escape: 27, ArrowUp: 38, ArrowDown: 40 }
export type Key = keyof typeof KEY_CODES

/** Chrome's words for an evaluate that was in flight when the page navigated. */
const NAVIGATED = /navigated or closed|Execution context was destroyed/

/** What a page gets for a request that was intercepted; undefined sends it on to the gateway. */
export type Answer =
  { readonly status: number; readonly headers?: Record<string, string>; readonly body: Json } | undefined

export interface Browser {
  readonly version: string
  /** A tab in a new browser context, with no cookies of any other tab's. */
  readonly openTab: () => Promise<Tab>
}

export const openBrowser = async (devTools: string, base: string, out: string): Promise<Browser> => {
  const version = (await (await fetch(`${devTools}/json/version`)).json()) as {
    readonly Browser: string
    readonly webSocketDebuggerUrl: string
  }
  const client = await connect(version.webSocketDebuggerUrl)
  mkdirSync(join(out, "captures"), { recursive: true })
  return {
    version: version.Browser,
    openTab: async () => {
      const { browserContextId } = await client.send("Target.createBrowserContext")
      return openIn(client, browserContextId, base, out)
    }
  }
}

const openIn = async (client: Client, browserContextId: string, base: string, out: string) => {
  const { targetId } = await client.send("Target.createTarget", { url: "about:blank", browserContextId })
  const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true })
  const tab = new Tab(client, sessionId, browserContextId, base, out)
  for (const domain of ["Page", "Runtime", "Log", "Network"]) await tab.send(`${domain}.enable`)
  // `:focus` only matches in a focused page, and another tab may hold the focus.
  await tab.send("Emulation.setFocusEmulationEnabled", { enabled: true })
  return tab
}

/** A page asked something that the check didn't expect. */
class UnexpectedDialog extends Error {}

export class Tab {
  /** What the page asks while whenAsked listens. */
  private answer: ((asked: string) => boolean) | undefined
  /** What it asked when nobody listened. */
  private unexpected: string | undefined
  /** Errors since the last `problems.length = 0`: exceptions, console errors, failed loads and 5xx answers. */
  readonly problems: Array<string> = []
  /** Off while a self-test provokes failures that nobody needs a picture of. */
  capturing = true

  constructor(
    private readonly client: Client,
    private readonly sessionId: string,
    private readonly contextId: string,
    readonly base: string,
    private readonly out: string
  ) {
    client.onEvent(({ method, params, sessionId: from }) => {
      if (from !== sessionId) return
      if (method === "Page.javascriptDialogOpening") this.answerDialog(`${params.type} ${params.message}`.trim())
      else this.noteProblem(method, params)
    })
  }

  /** Chrome answers nothing else while a dialog is open, so each gets an answer at once. */
  private answerDialog(asked: string) {
    if (this.answer === undefined) this.unexpected ??= asked
    const accept = this.answer?.(asked) ?? true
    this.client.send("Page.handleJavaScriptDialog", { accept }, this.sessionId).catch(() => {}) // it may have closed
  }

  /** Fails the check that made the page ask, instead of leaving the dialog to the next one. */
  private async withoutDialog<A>(answer: Promise<A>): Promise<A> {
    try {
      return await answer
    } finally {
      const asked = this.unexpected
      this.unexpected = undefined
      if (asked !== undefined) throw new UnexpectedDialog(`the page opened a dialog: ${asked}`)
    }
  }

  /** Runs what makes the page ask, answers with accept, and returns the dialog's kind and words. */
  async whenAsked(accept: boolean, expression: string): Promise<string> {
    const asked = Promise.withResolvers<string>()
    const timer = setTimeout(() => asked.reject(new Error("the page asked nothing in 5 s")), 5000)
    this.answer = (words) => {
      asked.resolve(words)
      return accept
    }
    try {
      const [words] = await Promise.all([asked.promise, this.evaluate(expression)])
      return words
    } finally {
      clearTimeout(timer)
      this.answer = undefined
    }
  }

  private noteProblem(method: string, params: Json) {
    const note = (problem: string) => void this.problems.push(problem.slice(0, 300))
    if (method === "Runtime.exceptionThrown") {
      const { exception, text } = params.exceptionDetails
      note(`exception: ${exception?.description ?? text}`)
    } else if (method === "Log.entryAdded") {
      const { level, text } = params.entry
      if (level === "error" && !/status of (4\d\d)/.test(text)) note(`console: ${text}`)
    } else if (method === "Network.responseReceived") {
      const { status, url } = params.response
      if (status >= 500) note(`HTTP ${status}: ${url.replace(this.base, "")}`)
    } else if (method === "Network.loadingFailed") {
      if (!params.canceled && params.type !== "Ping") note(`load failed (${params.errorText}): ${params.type}`)
    }
  }

  send(method: string, params: object = {}) {
    return this.withoutDialog(this.client.send(method, params, this.sessionId))
  }

  evaluate(expression: string) {
    return this.withoutDialog(evaluate(this.client.send, expression, this.sessionId))
  }

  /** Evaluates it as something the person did, without which Chrome lets no player start. */
  evaluateAsPress(expression: string) {
    return this.withoutDialog(evaluate(this.client.send, expression, this.sessionId, true))
  }

  /** Polls until expression is truthy and returns its value. Fails with the address, console and a capture. */
  async until(what: string, expression: string, timeoutMs = 15_000): Promise<Json> {
    let last: Json
    for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await Bun.sleep(40)) {
      try {
        last = await this.evaluate(expression)
        if (last) return last
      } catch (error) {
        if (error instanceof UnexpectedDialog) throw error
        last = String(error)
      }
    }
    const capture = await this.capture(`stuck-${what}`)
    const url: string = await this.evaluate("location.href").catch(() => "?")
    throw new Error(
      `waited ${timeoutMs} ms for: ${what}\n  at ${url.replace(this.base, "")}; last value ${JSON.stringify(last)?.slice(0, 200)}\n  capture ${capture}\n  console: ${this.problems.slice(-3).join(" | ") || "clean"}`
    )
  }

  async open(path: string) {
    try {
      await this.send("Page.navigate", { url: path.startsWith("http") ? path : this.base + path })
    } catch (error) {
      // The page it leaves for is on its way, and the next navigation must not cross it.
      if (error instanceof UnexpectedDialog) await this.settle()
      throw error
    }
    await this.settle()
  }

  /** Waits for the page to load, its fonts, htmx and two drawn frames, over any navigation of its own. */
  async settle() {
    for (const deadline = Date.now() + 15_000; ;) {
      try {
        await this.until("the page to load", `document.readyState === "complete" && location.href !== "about:blank"`)
        await this.evaluate(`document.fonts.ready.then(() => true)`)
        await this.until("htmx to go quiet", `!document.querySelector(".htmx-request")`)
        await this.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`)
        return
      } catch (error) {
        if (!NAVIGATED.test(String(error)) || Date.now() > deadline) throw error
      }
    }
  }

  async setScreen(
    width: number,
    options: { readonly theme?: string; readonly reducedMotion?: boolean; readonly touch?: boolean } = {}
  ) {
    const { theme = "light", reducedMotion = false, touch = width < 1024 } = options
    const height = width < 768 ? 800 : 900
    const deviceScaleFactor = touch ? 2 : 1
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile: touch })
    await this.send("Emulation.setTouchEmulationEnabled", { enabled: touch })
    await this.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: theme },
        { name: "prefers-reduced-motion", value: reducedMotion ? "reduce" : "no-preference" }
      ]
    })
  }

  /** Saves a picture of the page and returns its path within the results. */
  async capture(name: string) {
    if (!this.capturing) return "(not captured)"
    const file = `captures/${slug(name)}.png`
    try {
      const { data } = await this.send("Page.captureScreenshot", { format: "png" })
      await Bun.write(join(this.out, file), Buffer.from(data, "base64"))
      return file
    } catch (error) {
      return `(no capture: ${error})`
    }
  }

  /** Saves a picture of the whole page, however far it scrolls. */
  async captureWhole(name: string) {
    const { cssContentSize } = await this.send("Page.getLayoutMetrics")
    const { data } = await this.send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height, scale: 1 }
    })
    await Bun.write(join(this.out, `captures/${slug(name)}.png`), Buffer.from(data, "base64"))
  }

  async press(key: Key) {
    const event = { key, code: key, windowsVirtualKeyCode: KEY_CODES[key] }
    // Enter only activates a control as a keyDown that carries text.
    const down = key === "Enter" ? { type: "keyDown", text: "\r", unmodifiedText: "\r" } : { type: "rawKeyDown" }
    await this.send("Input.dispatchKeyEvent", { ...event, ...down })
    await this.send("Input.dispatchKeyEvent", { ...event, type: "keyUp" })
  }

  async chooseFile(selector: string, path: string) {
    const { root } = await this.send("DOM.getDocument")
    const { nodeId } = await this.send("DOM.querySelector", { nodeId: root.nodeId, selector })
    await this.send("DOM.setFileInputFiles", { nodeId, files: [path] })
  }

  /** Gives pages a function of that name, and calls report with what they pass to it. */
  async onReport(name: string, report: (text: string) => void) {
    this.client.onEvent(({ method, params, sessionId }) => {
      if (method === "Runtime.bindingCalled" && sessionId === this.sessionId && params.name === name)
        report(params.payload)
    })
    await this.send("Runtime.addBinding", { name })
  }

  /**
   * Asks answer about each request that matches urlPattern, until the returned function is called.
   * The page waits for as long as answer does.
   */
  async intercept(urlPattern: string, answer: (body: string) => Promise<Answer> | Answer) {
    const stopListening = this.client.onEvent(async ({ method, params, sessionId }) => {
      if (method !== "Fetch.requestPaused" || sessionId !== this.sessionId) return
      const { requestId, request } = params
      // Chrome splits a long body into entries and leaves postData out.
      const entries = ((request.postDataEntries ?? []) as ReadonlyArray<{ readonly bytes?: string }>).map(({ bytes }) =>
        Buffer.from(bytes ?? "", "base64")
      )
      const given = await answer(request.postData ?? Buffer.concat(entries).toString())
      const reply =
        given === undefined
          ? this.send("Fetch.continueRequest", { requestId })
          : this.send("Fetch.fulfillRequest", {
              requestId,
              responseCode: given.status,
              responseHeaders: Object.entries({ "content-type": "application/json", ...given.headers }).map(
                ([name, value]) => ({ name, value })
              ),
              body: Buffer.from(JSON.stringify(given.body)).toString("base64")
            })
      await reply.catch(() => {}) // the page may have cancelled it
    })
    await this.send("Fetch.enable", { patterns: [{ urlPattern }] })
    return async () => {
      stopListening()
      await this.send("Fetch.disable")
    }
  }

  /** The addresses asked for from now on, by the page and by its workers. The list grows as they are. */
  async recordRequests(): Promise<ReadonlyArray<string>> {
    const urls: Array<string> = []
    const sessions = new Set([this.sessionId])
    this.client.onEvent(({ method, params, sessionId }) => {
      if (sessionId === undefined || !sessions.has(sessionId)) return
      if (method === "Network.requestWillBeSent") urls.push(params.request.url)
      if (method !== "Target.attachedToTarget") return
      sessions.add(params.sessionId)
      const watch = async () => {
        await this.client.send("Network.enable", {}, params.sessionId)
        await this.client.send("Runtime.runIfWaitingForDebugger", {}, params.sessionId)
      }
      watch().catch(() => {}) // the worker may be gone already
    })
    await this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
    return urls
  }

  async setOffline(offline: boolean) {
    const unlimited = { latency: 0, downloadThroughput: -1, uploadThroughput: -1 }
    await this.send("Network.emulateNetworkConditions", { offline, ...unlimited })
  }

  /** The name a screen reader gives the first element that matches. */
  async accessibleName(selector: string): Promise<string> {
    const { root } = await this.send("DOM.getDocument")
    const { nodeId } = await this.send("DOM.querySelector", { nodeId: root.nodeId, selector })
    const { nodes } = await this.send("Accessibility.getPartialAXTree", { nodeId, fetchRelatives: false })
    return nodes[0]?.name?.value ?? ""
  }

  async hasSessionCookie() {
    const { cookies } = await this.send("Network.getCookies", { urls: [this.base] })
    return cookies.some((cookie: Json) => cookie.httpOnly)
  }

  /** Runs use with a second tab of the same browser: they share cookies and storage, as two tabs of a person do. */
  async withTabBeside(use: (beside: Tab) => Promise<void>) {
    const beside = await openIn(this.client, this.contextId, this.base, this.out)
    try {
      await beside.setScreen(390)
      await use(beside)
    } finally {
      await beside.send("Page.close")
    }
  }

  /** Runs a script before every page's own, until the returned function is called. */
  async beforeEachPage(source: string) {
    const { identifier } = await this.send("Page.addScriptToEvaluateOnNewDocument", { source })
    return () => this.send("Page.removeScriptToEvaluateOnNewDocument", { identifier })
  }

  /** Closes the tab with its cookies and storage. */
  async close() {
    await this.client.send("Target.disposeBrowserContext", { browserContextId: this.contextId })
  }
}
