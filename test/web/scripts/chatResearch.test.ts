// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Following a research: its report becomes the reply, it is found again, and a stop reaches the gateway. */
import { expect, test } from "bun:test"
import { chatOf, script, useGlobals } from "./support.ts"

const { clock, goOn, offer, research } = await script("chat-research")
const { replay } = await script("chat-replay")
const store = await script("chat-store")
const globals = useGlobals()

/** As much of an element as a card is made with. test/browser/pages/researchJourneys.ts tests the card itself. */
class Node {
  readonly dataset: Record<string, string> = {}
  children: Array<Node | string> = []
  readonly on = new Map<string, () => unknown>()
  own = ""
  get textContent(): string {
    return this.own + this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("")
  }
  set textContent(text: string) {
    this.children = []
    this.own = text
  }
  get lastElementChild() {
    return this
  }
  append(...nodes: Array<Node | string>) {
    this.children.push(...nodes)
  }
  before(...nodes: Array<Node | string>) {
    this.append(...nodes)
  }
  replaceChildren(...nodes: Array<Node | string>) {
    this.children = nodes
  }
  addEventListener(name: string, act: () => unknown) {
    this.on.set(name, act)
  }
  querySelectorAll() {
    return []
  }
  querySelector() {
    return this
  }
  contains() {
    return false
  }
  setAttribute() {}
  focus() {}
  remove() {}
  get all(): Array<Node> {
    return [this, ...this.children.flatMap((c) => (typeof c === "string" ? [] : c.all))]
  }
}

const ID = "0123456789abcdef"
const SOURCE = { n: 3, url: "https://a.example/x", title: "Tides", date: "2026-01-02", notes: 2 }
const LOOKING = {
  id: ID,
  version: 4,
  status: "looking",
  doing: "reading",
  question: "When?",
  parts: ["When?"],
  first_searches: [["tides harbor", "high water"]],
  most: { parts: 6, searches: 24, pages: 24 },
  steps: [{ kind: "search", text: "tides" }],
  sources: [],
  searches: 1,
  pages: 0,
  notes: 0,
  elapsed_ms: 61_000
}
const DONE = {
  ...LOOKING,
  version: 9,
  status: "done",
  report: "At noon [3].",
  sources: [SOURCE],
  steps: [
    { kind: "search", text: "tides" },
    { kind: "page", text: "Tides", url: SOURCE.url },
    { kind: "page", text: "Closed", url: "https://b.example/", error: "it refuses" }
  ]
}
const missing = () => Response.json({ error: { message: "Not found", code: "research_not_found" } }, { status: 404 })

type Answer = (path: string, method: string) => object | undefined
/** A page over a gateway that gives `answers` in turn to each look at the research. */
const page = (answers: ReadonlyArray<object | "gone" | "offline">, other: Answer = () => undefined) => {
  const asked: Array<string> = []
  const bodies: Array<any> = []
  const left = [...answers]
  let shown = () => {}
  globals({
    CSS: { supports: () => false },
    document: {
      hidden: false,
      documentElement: { dataset: {} },
      activeElement: null,
      createElement: () => new Node(),
      querySelector: () => new Node(),
      // As if the page was just shown again, so that nothing here waits for the clock.
      addEventListener: (_: string, act: () => void) => {
        shown = act
        queueMicrotask(() => shown())
      },
      removeEventListener() {},
      dispatchEvent() {}
    },
    fetch: async (path: string, init: RequestInit = {}) => {
      init.signal?.throwIfAborted()
      const method = init.method ?? "GET"
      asked.push(`${method} ${path.slice(path.indexOf("/research"))}`)
      if (typeof init.body === "string") bodies.push(JSON.parse(init.body))
      const given = other(path, method)
      if (given !== undefined) return given instanceof Response ? given : Response.json(given)
      if (method !== "GET") return new Response(null, { status: 204 })
      const next = left.shift() ?? "gone"
      if (next === "offline") throw new TypeError("Failed to fetch")
      return next === "gone" ? missing() : next instanceof Response ? next : Response.json(next)
    }
  })
  return { asked, bodies }
}
const unchanged = () => new Response(null, { status: 204 })

const following = (answer: Record<string, unknown>, more: object = {}) => {
  const said: Array<string> = []
  const controller = new AbortController()
  let saves = 0
  return {
    said,
    controller,
    saves: () => saves,
    work: { answer, controller },
    begun() {},
    changed() {},
    save: async () => void saves++,
    announce: (words: string) => said.push(words),
    ...more
  }
}

test("a research's report becomes the reply, with its steps and the sources it read", async () => {
  const { asked, bodies } = page(
    [{ ...LOOKING, status: "planned", version: 1 }, LOOKING, unchanged(), "offline", DONE],
    (path, method) => (method === "POST" && path.endsWith("/research") ? { ...LOOKING, status: "planning" } : undefined)
  )
  const answer: any = { id: "a", role: "assistant", text: "" }
  const chat = chatOf([
    { id: "1", role: "user", text: "Hello" },
    {
      id: "2",
      role: "assistant",
      text: "Hi [2]",
      web: { steps: [], sources: [{ n: 2, url: "https://old.example/" }] }
    },
    { id: "3", role: "user", text: "When?", research: true },
    answer
  ])
  const f = following(answer)
  await research({ chat, answer, model: { id: "m" }, stop() {}, ...f })
  expect(bodies[0]).toEqual({
    question: "When?",
    model: "m",
    context: "Person: Hello\n\nAnswer: Hi [2]",
    first_source: 3
  })
  expect(answer).toMatchObject({ text: "At noon [3].", research: ID })
  expect(answer.web.sources).toEqual([{ n: 3, url: SOURCE.url, title: "Tides", read: true }])
  expect(answer.web.steps).toEqual([
    { kind: "search", text: "tides", state: "done" },
    { kind: "page", text: "Tides", state: "done", found: [3] },
    { kind: "page", text: "Closed", state: "failed", note: "it refuses" }
  ])
  expect(f.said).toEqual(["The plan is ready. Look it over and start.", "The research has started."])
  // It asks only for what is new, goes on after a lost connection, and lets the gateway forget the research.
  expect(asked.filter((a) => a.startsWith("GET"))).toEqual(
    ["", 1, 4, 4, 4].map((v) => `GET /research/${ID}?after=${v}`)
  )
  expect(asked.at(-1)).toBe(`DELETE /research/${ID}`)
  expect(f.saves()).toBe(2)
})

test("a page that comes back goes on with its research, through the way it finds any reply again", async () => {
  page([DONE])
  const answer: any = { id: "a", role: "assistant", text: "", research: ID, interrupted: "Interrupted" }
  const f = following(answer)
  expect(await replay({ run: { research: ID }, ...f })).toEqual({ said: "Reply finished" })
  expect(answer.text).toBe("At noon [3].")
  expect("interrupted" in answer || "pending" in answer).toBe(false)
})

test("one the gateway no longer has says so, and a report that is here already stays", async () => {
  page(["gone"])
  const lost: any = { id: "a", role: "assistant", text: "", research: ID }
  const { error } = await goOn(following(lost))
  expect(error.message).toContain("isn’t on this LocalBase any more")
  page(["gone"])
  const web = { steps: [], sources: [] }
  const kept: any = { id: "a", role: "assistant", text: "At noon.", research: ID, web }
  expect(await goOn(following(kept))).toEqual({ said: "Reply finished" })
  expect(kept).toMatchObject({ text: "At noon.", web })
})

test("one that failed with nothing to write up ends the reply with the reason", async () => {
  const { asked } = page([{ ...LOOKING, status: "failed", error: "Nothing was found.", can_write: false }])
  const { error } = await goOn(following({ id: "a", role: "assistant", text: "", research: ID }))
  expect(error.message).toBe("Nothing was found.")
  expect(asked.at(-1)).toBe(`DELETE /research/${ID}`)
})

test("a stop ends it on the gateway too", async () => {
  const { asked } = page(Array.from({ length: 50 }, () => LOOKING))
  const answer: any = { id: "a", role: "assistant", text: "", research: ID }
  const f = following(answer)
  const over = goOn({ ...f, announce: () => f.controller.abort() })
  expect(await over).toEqual({ said: "Stopped" })
  expect(asked.at(-1)).toBe(`DELETE /research/${ID}`)
  expect(answer.interrupted).toBeTruthy()
})

test("a research whose chat is gone is offered as a new chat, and one that is here isn't", async () => {
  const other = "fedcba9876543210"
  page([
    {
      data: [
        { id: ID, question: "Here?", status: "looking" },
        { id: other, question: "Lost?", status: "done" }
      ]
    }
  ])
  const cards: Array<Node> = []
  const added: Array<Array<any>> = []
  let n = 0
  await offer({
    chats: () => [chatOf([{ id: "a", role: "assistant", text: "", research: ID }])],
    fresh: () => "new chat",
    add: (...all: Array<any>) => added.push(all),
    warn: (text: string) => {
      const card = new Node()
      card.append(text)
      cards.push(card)
      return card
    },
    uuid: () => `id-${n++}`
  })
  expect(cards.map((c) => c.children[0])).toEqual(["Your research “Lost?” is finished. Its chat isn’t on this page."])
  await cards[0]!.all
    .find((b) => b.own === "Open it as a new chat" || b.textContent === "Open it as a new chat")!
    .on.get("click")!()
  expect(added).toEqual([
    [
      "new chat",
      { id: "id-0", role: "user", text: "Lost?", research: true },
      { id: "id-1", role: "assistant", text: "", research: other, arriving: "" }
    ]
  ])
})

test("a kept chat remembers its research, and nothing odd in its place", () => {
  const chat = chatOf([
    { id: "1", role: "user", text: "When?", research: true },
    { id: "2", role: "assistant", text: "", research: ID, parent: "1" }
  ])
  const stored = store.storedChat(chat)
  expect(store.parseChat(stored).all.map((m: any) => m.research)).toEqual([true, ID])
  stored.messages[1].research = { id: ID }
  expect(store.parseChat(stored).all[1].research).toBeUndefined()
})

test("a reply that was kept before its research began is kept with it after", () => {
  const withResearch = (research: string) =>
    chatOf([
      { id: "1", role: "user", text: "When?", research: true },
      { id: "2", role: "assistant", text: "", research, parent: "1", arriving: "" }
    ])
  const kept = store.parseChat(store.storedChat(withResearch("")))
  expect(store.mergeInto(kept, store.parseChat(store.storedChat(withResearch(ID))))).toBe(true)
  expect(kept.all[1].research).toBe(ID)
  expect(store.mergeInto(kept, store.parseChat(store.storedChat(withResearch(""))))).toBe(false)
  expect(kept.all[1].research).toBe(ID)
})

test("time is shown in minutes and seconds", () => {
  expect([0, 61_000, 3_599_999].map(clock)).toEqual(["0:00", "1:01", "59:59"])
})
