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
  removeAttribute() {}
  focus() {}
  remove() {}
  get all(): Array<Node> {
    return [this, ...this.children.flatMap((c) => (typeof c === "string" ? [] : c.all))]
  }
}

const ID = `research_${"0123456789abcdef".repeat(2)}`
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
  const kept = more as { readonly kept?: boolean }
  return {
    said,
    controller,
    saves: () => saves,
    work: { answer, controller },
    begun() {},
    changed() {},
    save: async () => {
      saves++
      return kept.kept !== false
    },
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
  // It asks only for what is new, goes on after a lost connection, and says that the chat has it.
  expect(asked.filter((a) => a.startsWith("GET"))).toEqual(
    ["", 1, 4, 4, 4].map((v) => `GET /research/${ID}?after=${v}`)
  )
  expect(asked.at(-1)).toBe(`POST /research/${ID}/delivered`)
  expect(asked.join()).not.toContain("DELETE")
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

test("a report whose chat couldn't be kept isn't said to be delivered", async () => {
  const { asked } = page([DONE])
  const answer: any = { id: "a", role: "assistant", text: "", research: ID }
  await goOn(following(answer, { kept: false }))
  expect(answer.text).toBe("At noon [3].")
  expect(asked).toEqual([`GET /research/${ID}?after=`])
})

const failing = (status: number) => Response.json({ error: { message: `no ${status}` } }, { status })
/** Waits until something holds. */
const until = async (ok: () => unknown) => {
  for (let i = 0; i < 1000 && !ok(); i++) await Bun.sleep(1)
  expect(ok()).toBeTruthy()
}

test("what fails on its way is asked again, and deletes nothing", async () => {
  const { asked } = page([failing(502), failing(429), failing(408), failing(503), LOOKING, failing(500), DONE])
  const answer: any = { id: "a", role: "assistant", text: "", research: ID, arriving: "" }
  expect(await goOn(following(answer))).toEqual({ said: "Reply finished" })
  expect(answer.text).toBe("At noon [3].")
  expect(asked.join()).not.toContain("DELETE")
})

test.each([401, 403])("after a %p the research is kept, and the reply is still to come", async (status) => {
  const { asked } = page([LOOKING, failing(status)])
  const answer: any = { id: "a", role: "assistant", text: "", research: ID, arriving: "" }
  const { error } = await goOn(following(answer))
  expect(error.message).toContain(status === 401 ? "Your session ended" : "no 403")
  expect(asked.join()).not.toContain("DELETE")
  expect(answer).toMatchObject({ research: ID, away: true })
  // It is found again once that is over.
  page([DONE])
  await goOn(following(answer))
  expect(answer.text).toBe("At noon [3].")
  expect("away" in answer).toBe(false)
})

/** Follows a research whose card can be looked at and pressed. */
const withCard = (answers: ReadonlyArray<object | "gone" | "offline">, other?: Answer) => {
  const p = page(answers, other)
  const made: Array<Node> = []
  const { document, fetch } = globalThis as any
  // The page asks without end, so that each look gives the event loop a turn.
  globals({ fetch: async (...given: Array<unknown>) => (await Bun.sleep(1), fetch(...given)) })
  document.createElement = () => {
    const node = new Node()
    made.push(node)
    return node
  }
  const card = () => made.find((n) => "research" in n.dataset)!
  const press = (label: string) =>
    card()
      .all.find((b) => b.textContent === label && b.on.has("click"))!
      .on.get("click")!()
  const answer: any = { id: "a", role: "assistant", text: "", research: ID, arriving: "" }
  const f = following(answer)
  return { ...p, f, answer, made, says: () => card()?.textContent ?? "", press, over: goOn(f) }
}
const STOPPED = { ...LOOKING, version: 6, status: "stopped", error: "", can_write: true, pages: 4, notes: 2 }
const always =
  (next: () => object): Answer =>
  (_, method) =>
    method === "GET" ? next() : undefined

test.each(["card", "message box"])("Stop in the %s keeps what was found, to write up or to delete", async (where) => {
  let now: object = LOOKING
  const t = withCard([], (path, method) => {
    if (method !== "GET") {
      if (path.endsWith("/stop")) now = STOPPED
      if (path.endsWith("/finish")) now = DONE
      return new Response(null, { status: 204 })
    }
    return now
  })
  await until(() => t.says().includes("Reading pages"))
  if (where === "card") t.press("Stop")
  else (t.f.controller as any).halt()
  await until(() => t.says().includes("It had read 4 pages."))
  expect(t.asked).toContain(`POST /research/${ID}/stop`)
  expect(t.f.controller.signal.aborted).toBe(false)
  // The message box's Stop, pressed again, throws nothing away.
  ;(t.f.controller as any).halt()
  expect(t.f.controller.signal.aborted).toBe(false)
  if (where === "card") {
    t.press("Write up what was found")
    expect(await t.over).toEqual({ said: "Reply finished" })
    expect(t.asked.join()).not.toContain("DELETE")
  } else {
    t.press("Delete it")
    expect(await t.over).toEqual({ said: "Stopped" })
    await until(() => t.asked.at(-1) === `DELETE /research/${ID}`)
  }
  expect("halt" in t.f.controller).toBe(false)
})

test("Stop before anything was found ends it", async () => {
  let now: object = LOOKING
  const t = withCard([], (path, method) => {
    if (path.endsWith("/stop")) now = { ...STOPPED, can_write: false }
    return method === "GET" ? now : new Response(null, { status: 204 })
  })
  await until(() => t.says().includes("Reading pages"))
  t.press("Stop")
  expect(await t.over).toEqual({ said: "Stopped" })
  await until(() => t.asked.at(-1) === `DELETE /research/${ID}`)
})

test("a research that ended can still be written up by a page that comes back", async () => {
  const t = withCard(
    [],
    always(() => ({ ...STOPPED, error: "LocalBase restarted while this was going." }))
  )
  await until(() => t.says().includes("LocalBase restarted while this was going. It had read 4 pages."))
  t.press("Delete it")
  await t.over
})

test("that LocalBase can't be reached is said once, and taken back by any answer", async () => {
  let give: () => object = () => LOOKING
  const t = withCard(
    [],
    always(() => give())
  )
  await until(() => t.says().includes("Reading pages"))
  const words = "LocalBase can’t be reached"
  let set = 0
  const proto = Object.getOwnPropertyDescriptor(Node.prototype, "textContent")!
  for (const node of t.made)
    Object.defineProperty(node, "textContent", {
      get: proto.get!,
      set(this: Node, text: string) {
        if (text.startsWith(words)) set++
        proto.set!.call(this, text)
      }
    })
  const before = t.asked.length
  give = () => failing(502)
  await until(() => t.asked.length > before + 5)
  expect([t.says().includes(words), set]).toEqual([true, 1])
  give = unchanged
  await until(() => !t.says().includes(words))
  t.f.controller.abort()
  await t.over
})

test("the plan gets the last 4,000 characters of the chat", async () => {
  const { bodies } = page([DONE], (path, method) =>
    method === "POST" && path.endsWith("/research") ? LOOKING : undefined
  )
  const answer: any = { id: "a", role: "assistant", text: "" }
  const chat = chatOf([
    { id: "1", role: "user", text: "EARLY" + "x".repeat(5000) + "LATE" },
    { id: "3", role: "user", text: "When?", research: true },
    answer
  ])
  await research({ chat, answer, model: { id: "m" }, stop() {}, ...following(answer) })
  expect(bodies[0].context).toHaveLength(4000)
  expect(bodies[0].context).toEndWith("xLATE")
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
  const other = `research_${"fedcba9876543210".repeat(2)}`
  page([
    {
      data: [
        { id: ID, question: "Here?", status: "looking" },
        { id: other, question: "Lost?", status: "done" },
        { id: "research_read", question: "Read?", status: "done", delivered: true },
        { id: "research_left", question: "Left?", status: "looking" }
      ]
    }
  ])
  const cards: Array<Node> = []
  const added: Array<Array<any>> = []
  let n = 0
  await offer({
    chats: () => [
      chatOf([
        { id: "a", role: "assistant", text: "", research: ID, arriving: "" },
        // Nothing follows this one any more.
        { id: "b", role: "assistant", text: "", research: "research_left" }
      ])
    ],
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
  expect(cards.map((c) => c.children[0])).toEqual([
    "Your research “Lost?” is finished. Its chat isn’t on this page.",
    "Your research “Left?” is still going. Its chat isn’t on this page."
  ])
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
  for (const odd of [{ id: ID }, "../voices/mine", ID + "/..", ID.toUpperCase(), "research_1", [ID]]) {
    stored.messages[1].research = odd
    expect(store.parseChat(stored).all[1].research).toBeUndefined()
  }
  stored.messages[1].research = ""
  expect(store.parseChat(stored).all[1].research).toBe("")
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

test("whatever a research's id is, it stays one part of an address", async () => {
  const { asked } = page(["gone"])
  await goOn(following({ id: "a", role: "assistant", text: "", research: "../voices/mine" }))
  expect(asked).toEqual(["GET /research/..%2Fvoices%2Fmine?after="])
})

test("time is shown in minutes and seconds", () => {
  expect([0, 61_000, 3_599_999].map(clock)).toEqual(["0:00", "1:01", "59:59"])
})
