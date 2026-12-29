// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * One chat in two tabs while replies arrive: the functions of chat.js that get a reply, follow another
 * tab's and keep the chat, with its real storage and runs scripts. What draws the page is left out.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import { FakeDatabases } from "./fakeDatabase.ts"
import { chatOf, delta, events, MemoryStorage, script, useGlobals } from "./support.ts"

const core = await script("chat-core")
const saving = await script("chat-saving")
const { streamText } = await script("chat-stream")
const { giveUp, replay } = await script("chat-replay")
const globals = useGlobals()
const DATABASE = "localbase.chats.ann"

/** The parts of chat.js under test, as they are in the file. A name that is gone from it is an error. */
const source = readFileSync(new URL("../../../assets/web/static/js/chat.js", import.meta.url), "utf8")
const parts = [
  ...["saidWhy", "lockName", "watched", "maxLive", "isEmpty", "canRetry", "collected"].map((name) => [
    `const ${name} =`,
    "\n"
  ]),
  ...["save", "sync", "watch", "elsewhere", "reply", "settle", "placeOf", "collect", "reattach", "retry", "fail"].map(
    (name) => [source.includes(`\nasync function ${name}(`) ? `async function ${name}(` : `function ${name}(`, "\n}\n"]
  )
].map(([head, end]) => {
  const from = source.indexOf(`\n${head}`)
  if (from < 0) throw new Error(`chat.js has no "${head}"`)
  return source.slice(from, source.indexOf(end!, from + 1) + end!.length)
})
const startPage = new Function(
  "store",
  "core",
  "runs",
  "navigator",
  "loaded",
  "say",
  "loadReplay",
  "streamText",
  `"use strict";
  const { addMessage, branchAt, chatContext, dropMessage, interruptReply, phaseLabel, steerAbortReason, touch } = core;
  const nothing = () => {}, uuid = () => crypto.randomUUID();
  const render = nothing, renderConversations = nothing, rerenderMessage = nothing, openFiles = nothing, setBusy = nothing;
  const scrollToEnd = nothing, announce = nothing, warn = nothing, loadCatalog = nothing, offerSaving = async () => {};
  const setInterval = nothing, clearInterval = nothing, requestAnimationFrame = nothing, cancelAnimationFrame = nothing;
  const CSS = { escape: String }, list = { querySelector: nothing }, storage = undefined, catalog = [], permissions = [];
  const showError = say, showFailure = (e) => say(e.message);
  const filesReady = undefined, tooMany = nothing, used = nothing, readyModel = () => ({ id: "m" }), errorBox = { replaceChildren: nothing };
  const post = nothing, media = undefined, mediaUrls = [], isRefusal = () => false;
  const loadExtra = async () => {}, extra = { withoutCalls: (messages) => messages, said: () => "" }, page = {};
  const contextSizes = async () => ({ contextWindow: nothing, overflowContext: (why) => why === "Too long." && 4096, learnContext: nothing, planFor: nothing, thinks: nothing, goingOn: nothing, cutOf: () => "room" });
  const instructionsOf = nothing, canChat = true, taken = new Set(), SessionRequiredError = class {};
  const runChat = async ({ post, signal, append, reasoning, cut }) =>
    streamText(await post({}, signal), append, reasoning, (why) => why === "length" && cut({}));
  const loadTurn = async () => ({ runChat });
  const live = new Map(), waiting = new Set(), problems = new Map();
  let conversations = loaded.chats, persistent = loaded.saving, active = conversations[0], follow = true;
  const select = nothing, show = nothing, liveHere = () => live.get(active.id);
  ${parts.join("\n")}
  return { chat: active, live, save, reply, collect, sync, retry, canRetry };`
)

const loadReplay = async () => ({ giveUp, replay })
const openPage = (
  store: any,
  core: any,
  runs: any,
  navigator: any,
  loaded: any,
  say: (text: string) => void,
  load = loadReplay
) => startPage(store, core, runs, navigator, loaded, say, load, streamText)

/** A sequence of numbers below 1 that is the same for the same seed. */
const random = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
  return seed / 2_147_483_648
}
const never = new Promise<never>(() => {})
const turns = async (count: number) => {
  for (let i = 0; i < count; i++) await new Promise<void>((done) => setImmediate(done))
}

interface Run {
  readonly id: string
  readonly words: ReadonlyArray<string>
  sent: number
  status: "in_progress" | "completed" | "failed" | "cancelled"
}

/** The gateway's runs, each answer to a request coming after a wait. */
const gateway = (wait: () => Promise<void>, next: () => number) => {
  const runs = new Map<string, Run>()
  const all: Array<Run> = []
  const work = async (run: Run, last: number) => {
    while (run.status === "in_progress") {
      await wait()
      if (run.status !== "in_progress") return
      if (run.sent === last) run.status = last === run.words.length ? "completed" : "failed"
      else run.sent++
    }
  }
  const json = (value: unknown, status = 200) => Response.json(value, { status })
  const eventsOf = (run: Run) =>
    new Response(
      new ReadableStream({
        async start(controller) {
          const send = (id: number, event: string, data: unknown) =>
            controller.enqueue(
              new TextEncoder().encode(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
            )
          for (let at = 0; ;) {
            if (at < run.sent) send(at + 1, "chunk", delta({ content: run.words[at++] }))
            else if (run.status !== "in_progress") break
            else await turns(1)
          }
          send(run.sent + 1, "end", { id: run.id, status: run.status })
          controller.close()
        }
      })
    )
  const fetch = async (url: string, { method = "GET" }: RequestInit) => {
    const [id, what] = url.split("/_localbase/runs")[1]!.split("/").slice(1)
    await wait()
    if (id === undefined) return json({ data: [...runs.values()].map(({ id, status }) => ({ id, status })) })
    if (id === "v1") {
      const own = `run${all.length + 1}`
      const words = Array.from({ length: 2 + Math.floor(next() * 5) }, (_, i) => `${own}-${i + 1} `)
      const run: Run = { id: own, words, sent: 0, status: "in_progress" }
      runs.set(run.id, run)
      all.push(run)
      void work(run, next() < 0.15 ? Math.floor(next() * words.length) : words.length)
      return json({ id: run.id, status: run.status })
    }
    const run = runs.get(id)
    if (run === undefined) return json({ error: { message: "No such run." } }, 404)
    if (what === "events") return eventsOf(run)
    if (what === "cancel" && run.status === "in_progress") run.status = "cancelled"
    if (method === "DELETE") runs.delete(id)
    return json(run)
  }
  return { all, runs, fetch }
}

/** The browser's locks, for all tabs. A tab that is left lets go of its own. */
const lockManager = () => {
  const held = new Map<string, { readonly tab: object; readonly free: () => void }>()
  const queue: Array<{ readonly name: string; readonly tab: object; readonly take: () => void }> = []
  const pass = (name: string) => {
    held.delete(name)
    const at = queue.findIndex((waiting) => waiting.name === name)
    if (at >= 0) queue.splice(at, 1)[0]!.take()
  }
  const of = (tab: object) => ({
    query: async () => ({ held: [...held.keys()].map((name) => ({ name })) }),
    request: (name: string, ...rest: Array<any>) =>
      new Promise<void>((done) => {
        const [work, options] = [rest.pop(), rest.pop()]
        const take = () => {
          let over = false
          const free = () => {
            if (over) return
            over = true
            pass(name)
            done()
          }
          held.set(name, { tab, free })
          void Promise.resolve().then(async () => {
            const result = await (over || work({ name }))
            done(result)
            free()
          })
        }
        if (!held.has(name)) take()
        else if (options?.ifAvailable) void Promise.resolve(work(null)).then(done)
        else queue.push({ name, tab, take })
      })
  })
  const leave = (tab: object) => {
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i]!.tab === tab) queue.splice(i, 1)
    for (const lock of [...held.values()]) if (lock.tab === tab) lock.free()
  }
  return { of, leave }
}

let databases: FakeDatabases
const channels = new Set<any>()
beforeEach(() => {
  globals({
    document: { documentElement: { dataset: { person: "ann" } }, dispatchEvent() {} },
    sessionStorage: new MemoryStorage(),
    BroadcastChannel: class {
      hear: (event: object) => void = () => {}
      constructor() {
        channels.add(this)
      }
      postMessage(data: unknown) {
        for (const other of channels) if (other !== this) setImmediate(() => other.hear({ data }))
      }
      addEventListener(_: string, hear: (event: object) => void) {
        this.hear = hear
      }
    }
  })
})
afterEach(() => {
  databases?.drop(true)
  mock.restore()
})
afterAll(() => channels.clear()) // the pages here would go on hearing what other tests save

/** Scripts of a page that is left do nothing more, and hear of nothing. */
const until = (left: () => boolean, module: any) =>
  Object.fromEntries(
    Object.entries<any>(module).map(([name, value]) => [
      name,
      typeof value !== "function"
        ? value
        : (...args: Array<any>) => {
            if (left()) return never
            const result = value(...args)
            return result instanceof Promise
              ? result.then(
                  (r) => (left() ? never : r),
                  (e) => (left() ? never : Promise.reject(e))
                )
              : result
          }
    ])
  )

const scripts = await Promise.all(
  [1, 2].map(async () => ({ store: await script("chat-store", true), runs: await script("runs", true) }))
)

const quota = () => new DOMException("Full.", "QuotaExceededError")

describe("a page says what became of a chat", () => {
  /** What the page says after each save, given what comes of it: an answer of the store, or an error. */
  const saying = () => {
    const said: Array<string> = []
    let outcome: any
    const store = {
      saveChat: async () => {
        if (outcome instanceof Error) throw outcome
        return { on: true, files: true, ...outcome }
      }
    }
    const [open, other] = ["one", "other"].map((id) =>
      chatOf([{ id: "q", role: "user", text: "hi" }], { id, title: id })
    )
    const page = openPage(store, core, {}, {}, { chats: [open, other], saving: true }, (text: string) =>
      said.push(text)
    )
    return async (result: any, chat = open) => {
      outcome = result
      await page.save(chat)
      return said.splice(0)
    }
  }
  const inTab = { on: false, error: new Error("Full.") }

  test("once for each problem of each chat, and again when it changes or comes back", async () => {
    const after = saying()
    expect(await after(inTab)).toEqual([
      expect.stringMatching(/^This chat could not be saved.*kept until this tab closes\.$/)
    ])
    expect(await after(inTab)).toEqual([])
    expect(await after(quota())).toEqual([expect.stringMatching(/^This chat could not be kept/)])
    expect(await after(quota())).toEqual([])
    expect(await after({})).toEqual([])
    expect(await after(quota())).toHaveLength(1)
  })

  test("by its name when another is open", async () => {
    const after = saying()
    await after(quota())
    const other = chatOf([{ id: "q", role: "user", text: "hi" }], { id: "other", title: "other" })
    expect(await after(quota(), other)).toEqual([expect.stringMatching(/^“other” could not be kept/)])
  })

  test("with its files, when only the page has those", async () => {
    const after = saying()
    expect(await after({ ...inTab, files: false })).toEqual([
      expect.stringMatching(/its files go when you leave this page/)
    ])
    expect(await after({ files: false })).toEqual([expect.stringMatching(/^This chat is saved.*no room for its files/)])
  })
})

describe("a reply followed again", () => {
  const status = (code: number) => Object.assign(new Error("No such run."), { status: code })
  /** A page with one reply, whose run ends as given when it is followed. */
  const followed = async (reply: object, response: (how: any) => Response) => {
    databases = new FakeDatabases()
    globals({ indexedDB: databases, localStorage: new MemoryStorage() })
    const answer = { id: "a", role: "assistant", parent: "q", ...reply }
    await saving.startSaving([chatOf([{ id: "q", role: "user", text: "hi", parent: null }, answer])])
    const { store } = scripts[0]!
    const gone: Array<string> = []
    const run = { id: "r", status: "completed", place: { conversation: "c", answer: "a" } }
    const runs = {
      ACTIVE: new Set(),
      supported: async () => true,
      list: async () => [run],
      dismiss: async (id: string) => void gone.push(id),
      response: async (how: any) => response(how)
    }
    const said: Array<string> = []
    const navigator = { locks: lockManager().of({}) }
    const page = openPage(store, core, runs, navigator, await store.loadChats(), (text: string) => said.push(text))
    await page.collect()
    do await turns(20)
    while (page.live.size)
    const { pending: _, pendingText: __, ...shown } = page.chat.all[1]
    return {
      shown: JSON.parse(JSON.stringify(shown)),
      said,
      gone,
      kept: databases.rows(DATABASE, "chats").get("c").messages[1]
    }
  }
  const removed = () => {
    throw status(404)
  }

  test.each([
    ["nothing yet", { text: "" }],
    ["a part", { text: "half", reasoning: "why", interrupted: true, at: 7 }]
  ])("is as it was, time included, when its run is gone: %s", async (_, reply) => {
    const { shown, kept, said } = await followed(reply, removed)
    const was = { id: "a", role: "assistant", parent: "q", ...reply }
    expect([shown, kept, said]).toEqual([was, was, []])
  })

  test("is as it was when it can't be fetched, which is said", async () => {
    const reply = { text: "half", interrupted: true, at: 7 }
    const { shown, said } = await followed(reply, () => {
      throw new Error("Out of order.")
    })
    expect([shown, said]).toEqual([{ id: "a", role: "assistant", parent: "q", ...reply }, ["Out of order."]])
  })

  test("isn't fetched when it is whole, and its run goes", async () => {
    const { shown, gone } = await followed({ text: "whole", at: 7 }, removed)
    expect([shown.text, shown.at, gone]).toEqual(["whole", 7, ["r"]])
  })

  test("is whole once its run has brought the rest", async () => {
    const { shown, kept } = await followed({ text: "half", interrupted: true, at: 7 }, ({ onEnd }) => {
      onEnd({ id: "r", status: "completed" })
      return events(delta({ content: "half and half" }), "[DONE]")
    })
    expect([shown.text, shown.interrupted, kept.text]).toEqual(["half and half", undefined, "half and half"])
    expect(shown.at).toBeGreaterThan(7)
  })
})

describe("going on from a reply that ran out of room", () => {
  const CUT = { id: "a", role: "assistant", parent: "q", text: "one ", reasoning: "why", cut: "room", at: 7 }
  const ended = (why: string) => ({ choices: [{ index: 0, delta: {}, finish_reason: why }] })
  /** A page whose last reply was cut, going on from it with this stream. */
  const goingOn = async (response: () => Response, stop = false) => {
    databases = new FakeDatabases()
    globals({ indexedDB: databases, localStorage: new MemoryStorage() })
    await saving.startSaving([chatOf([{ id: "q", role: "user", text: "hi", parent: null }, CUT])])
    const { store } = scripts[0]!
    const places: Array<any> = []
    const page: any = openPage(
      store,
      core,
      {
        ACTIVE: new Set(),
        supported: async () => true,
        dismiss: async () => {},
        response: async ({ create }: any) => {
          places.push(create.place)
          if (stop) {
            page.live.get("c").controller.abort()
            throw new DOMException("Stopped", "AbortError")
          }
          return response()
        }
      },
      { locks: lockManager().of({}) },
      await store.loadChats(),
      () => {}
    )
    const old = page.chat.messages[1]
    core.branchAt(page.chat, old)
    await page.reply(page.chat, { id: "m" }, old, old)
    await turns(20)
    const [, last, ...more] = databases.rows(DATABASE, "chats").get("c").messages
    const { text, reasoning, cut, interrupted } = last
    return { kept: { text, reasoning, cut, interrupted }, more, places }
  }

  test("adds to it, and one reply is left", async () => {
    const { kept, more, places } = await goingOn(() => events(delta({ content: "two" }), ended("stop"), "[DONE]"))
    expect([kept, more]).toEqual([{ text: "one two", reasoning: "why" }, []] as any)
    expect(places[0]).toMatchObject({ from: "a", had: [4, 3] })
  })

  test("can run out again", async () => {
    const { kept, more } = await goingOn(() => events(delta({ content: "two" }), ended("length"), "[DONE]"))
    expect([kept.text, kept.cut, more]).toEqual(["one two", "room", []])
  })

  test("keeps what came when it breaks off", async () => {
    const { kept, more } = await goingOn(() => events(delta({ content: "two" })))
    expect([kept.text, kept.cut, kept.interrupted, more]).toEqual(["one two", undefined, true, []])
  })

  test.each([
    ["fails", () => events({ error: { message: "No." } }), false],
    ["is stopped", () => events("[DONE]"), true]
  ])("leaves it as it was when it %s before a word", async (_, response, stop) => {
    const { kept, more } = await goingOn(response, stop)
    expect([kept.text, kept.cut, kept.interrupted, more]).toEqual(["one ", "room", undefined, []])
  })

  test("can't be gone on from again once the model has no room for it", async () => {
    const { kept, more } = await goingOn(() => events({ error: { message: "Too long." } }))
    expect([kept.text, kept.cut, more]).toEqual(["one ", "full", []])
  })

  describe("whose page and run are gone", () => {
    const PLAIN = { id: "b", role: "assistant", parent: "q", text: "one ", reasoning: "why" }
    /** What is kept once a page has looked for the run of the last of these. */
    const looked = async (last: object, list: () => Array<object>, locks = lockManager()) => {
      databases = new FakeDatabases()
      globals({ indexedDB: databases, localStorage: new MemoryStorage() })
      await saving.startSaving([chatOf([{ id: "q", role: "user", text: "hi", parent: null }, CUT, last])])
      const { store, runs: real } = scripts[0]!
      const runs = { ...real, supported: async () => true, list: async () => list() }
      const page = openPage(store, core, runs, { locks: locks.of({}) }, await store.loadChats(), () => {})
      await page.collect()
      await turns(80)
      const of = (all: Array<any>) => all.slice(1).map((m) => [m.id, m.text, m.cut, !!m.interrupted, m.arriving])
      const kept = of(databases.rows(DATABASE, "chats").get("c").messages)
      expect(of(page.chat.all)).toEqual(kept)
      return { kept, shown: page.chat.messages.at(-1).id }
    }
    const old = ["a", "one ", "room", false, undefined]

    test.each([
      ["nothing", "one "],
      ["more", "one tw"]
    ])("is interrupted when it brought %s", async (_, text) => {
      const { kept, shown } = await looked({ ...PLAIN, text, arriving: "a" }, () => [])
      expect([kept, shown]).toEqual([[old, ["b", text, undefined, true, undefined]], "b"])
    })

    const textsOf = (all: Array<any>) => all.slice(1).map((m) => [m.id, m.text, !!m.interrupted])
    const keptTexts = () => textsOf(databases.rows(DATABASE, "chats").get("c").messages)

    test("keeps the whole answer of a tab that had no room to save it", async () => {
      databases = new FakeDatabases()
      const full = Object.assign(new MemoryStorage(), {
        setItem: () => {
          throw quota()
        }
      })
      globals({ indexedDB: databases, localStorage: new MemoryStorage(), sessionStorage: full })
      await saving.startSaving([chatOf([{ id: "q", role: "user", text: "hi", parent: null }, CUT])])
      const goOn = Promise.withResolvers<void>()
      const runs = {
        ...scripts[0]!.runs,
        supported: async () => true,
        list: async () => [],
        dismiss: async () => {},
        response: async () => {
          await goOn.promise
          return events(delta({ content: "two" }), ended("stop"), "[DONE]")
        }
      }
      const locks = lockManager()
      const open = async ({ store }: any) => {
        const page = openPage(store, core, runs, { locks: locks.of({}) }, await store.loadChats(), () => {})
        store.onOtherTab(({ id }: any) => void page.sync(id).catch(() => {}))
        return page
      }
      const first = await open(scripts[0]!)
      void first.retry(first.chat, true)
      await turns(40)
      const second = await open(scripts[1]!)
      databases.refuse = quota
      goOn.resolve()
      await turns(80)
      const id = first.chat.messages.at(-1).id
      expect([textsOf(first.chat.all), keptTexts()]).toEqual([
        [[id, "one two", false]],
        [
          ["a", "one ", false],
          [id, "one ", false]
        ]
      ])

      databases.refuse = undefined
      await second.collect()
      await turns(80)
      await first.save(first.chat)
      await turns(80)
      const whole = [[id, "one two", false]]
      const { chats } = await scripts[1]!.store.loadChats() // as after a reload
      expect([first.chat.all, second.chat.all, chats[0].all].map(textsOf)).toEqual([whole, whole, whole])
    })

    /** A page that opened while the last reply was arriving, and what the runs are, asked for the nth time. */
    const opened = async (list: (asked: number) => Array<object>) => {
      databases = new FakeDatabases()
      globals({ indexedDB: databases, localStorage: new MemoryStorage() })
      const last = { ...PLAIN, arriving: "a" }
      await saving.startSaving([chatOf([{ id: "q", role: "user", text: "hi", parent: null }, CUT, last])])
      const { store, runs: real } = scripts[0]!
      let asked = 0
      const runs = {
        ...real,
        supported: async () => true,
        list: async () => list(++asked),
        dismiss: async () => {},
        response: async ({ onEnd }: any) => {
          onEnd({ id: "r", status: "completed" })
          return events(delta({ content: "two" }), ended("stop"), "[DONE]")
        }
      }
      return openPage(store, core, runs, { locks: lockManager().of({}) }, await store.loadChats(), () => {})
    }

    test("stays as it is while what is kept can't be read, and another tab's answer stays too", async () => {
      const page = await opened((asked) => {
        if (asked === 2) {
          databases.shut = new Error("Can't be opened.")
          databases.drop(true)
        }
        return []
      })
      const row = databases.rows(DATABASE, "chats").get("c")
      Object.assign(row.messages[2], { text: "one two", at: 9, arriving: undefined })
      await page.collect()
      await turns(80)
      expect(page.chat.all[2]).toMatchObject({ text: "one ", arriving: "a" })
      databases.shut = undefined
      await page.save(page.chat)
      const both = [
        ["a", "one ", false],
        ["b", "one two", false]
      ]
      expect([keptTexts(), textsOf(page.chat.all)]).toEqual([both, both])
    })

    test("is whole once its run is listed after all", async () => {
      const place = { conversation: "c", answer: "b", from: "a", began: 7, had: [4, 3] }
      const page = await opened((asked) => (asked > 2 ? [{ id: "r", status: "completed", place }] : []))
      for (let i = 0; i < 2; i++) {
        await page.collect()
        do await turns(40)
        while (page.live.size)
      }
      const whole = [["b", "one two", false]]
      expect([keptTexts(), textsOf(page.chat.all)]).toEqual([whole, whole])
    })

    test.each(["", "half"])("is interrupted also as a reply of its own, with %j", async (text) => {
      const { kept } = await looked({ ...PLAIN, text, reasoning: undefined, arriving: "" }, () => [])
      expect(kept[1]).toEqual(["b", text, undefined, true, undefined])
    })

    const failing = () => {
      throw new Error("Out of order.")
    }
    const once = (then: () => Array<object>) => {
      let asked = 0
      return () => (asked++ ? then() : [])
    }
    test.each<[string, () => Array<object>]>([
      ["the runs can't be listed", failing],
      ["they can't be listed a second time", once(failing)],
      ["its run was started meanwhile", once(() => [{ id: "r", place: { answer: "b" } }])]
    ])("stays as it is when %s", async (_, list) => {
      const { kept } = await looked({ ...PLAIN, arriving: "a" }, list)
      expect(kept).toEqual([old, ["b", "one ", undefined, false, "a"]])
    })

    test("stays as it is while another tab has its lock", async () => {
      const locks = lockManager()
      void locks.of({}).request("localbase.reply.b", () => never)
      const { kept } = await looked({ ...PLAIN, arriving: "a" }, () => [], locks)
      expect(kept[1]).toEqual(["b", "one ", undefined, false, "a"])
    })

    test("an older version's reply isn't taken for one", async () => {
      const { kept } = await looked({ ...PLAIN, text: "whole" }, () => [])
      expect(kept[1]).toEqual(["b", "whole", undefined, false, undefined])
    })
  })

  test("isn't touched by a second tab while the first goes on, and what either gets is kept", async () => {
    databases = new FakeDatabases()
    globals({ indexedDB: databases, localStorage: new MemoryStorage() })
    await saving.startSaving([chatOf([{ id: "q", role: "user", text: "hi", parent: null }, CUT])])
    const locks = lockManager()
    const asked = [0, 0]
    const words = ["two", "2"]
    const goOn = Promise.withResolvers<void>()
    const open = async (i: number) => {
      const { store } = scripts[i]!
      const runs = {
        ACTIVE: new Set(),
        supported: async () => true,
        list: async () => [],
        dismiss: async () => {},
        response: async () => {
          asked[i]!++
          if (i === 0) await goOn.promise
          return events(delta({ content: words[i] }), ended("stop"), "[DONE]")
        }
      }
      const page = openPage(store, core, runs, { locks: locks.of({}) }, await store.loadChats(), () => {})
      store.onOtherTab(({ id }: any) => void page.sync(id).catch(() => {}))
      return page
    }
    const first = await open(0)
    void first.retry(first.chat, true)
    await turns(40)
    const second = await open(1)
    const copy = () => second.chat.messages.at(-1)
    expect([copy().text, copy().cut]).toEqual(["one ", undefined])
    // Before it has looked who is getting that reply, and after.
    for (let i = 0; i < 2; i++) await second.retry(second.chat, true)
    expect([asked, second.canRetry(copy())]).toEqual([[1, 0], false])

    // Even if it acts, as an older version of the page would, the first tab's answer stays.
    const unfinished = copy()
    core.branchAt(second.chat, unfinished)
    await second.reply(second.chat, { id: "m" }, unfinished, unfinished)
    goOn.resolve()
    await turns(120)
    const texts = databases
      .rows(DATABASE, "chats")
      .get("c")
      .messages.slice(1)
      .map((m: any) => m.text)
    expect(texts.toSorted()).toEqual(["one 2", "one two"])
    for (const { chat } of [first, second])
      expect(chat.all.map((m: any) => m.text).toSorted()).toEqual(["hi", ...texts].toSorted())
  })

  test.each([
    ["ran out", "length", "room"],
    ["is whole", "stop", undefined]
  ])("is found again after a reload, with what was there before, and %s", async (_, why, cut) => {
    databases = new FakeDatabases()
    globals({ indexedDB: databases, localStorage: new MemoryStorage() })
    const now = { ...CUT, id: "b", text: "one tw", at: undefined }
    await saving.startSaving([chatOf([{ id: "q", role: "user", text: "hi", parent: null }, CUT, now])])
    const { store } = scripts[0]!
    const place = { conversation: "c", answer: "b", from: "a", began: 7, had: [4, 3] }
    const runs = {
      ACTIVE: new Set(),
      supported: async () => true,
      list: async () => [{ id: "r", status: "completed", place }],
      dismiss: async () => {},
      response: async ({ onEnd }: any) => {
        onEnd({ id: "r", status: "completed" })
        return events(delta({ content: "two" }), ended(why), "[DONE]")
      }
    }
    const page = openPage(store, core, runs, { locks: lockManager().of({}) }, await store.loadChats(), () => {})
    await page.collect()
    do await turns(20)
    while (page.live.size)
    const [, ...left] = databases.rows(DATABASE, "chats").get("c").messages
    expect(left.map((m: any) => [m.id, m.text, m.reasoning, m.cut])).toEqual([["b", "one two", "why", cut]])
  })
})

test("a reply found again stays as it was while the code to replay it can't be loaded, and is got later", async () => {
  databases = new FakeDatabases()
  globals({ indexedDB: databases, localStorage: new MemoryStorage() })
  const half = { id: "a", role: "assistant", parent: "q", text: "one ", at: undefined }
  await saving.startSaving([chatOf([{ id: "q", role: "user", text: "hi", parent: null }, half])])
  const { store } = scripts[0]!
  const dismissed: Array<string> = []
  const runs = {
    ACTIVE: new Set(),
    supported: async () => true,
    list: async () => [{ id: "r", status: "completed", place: { conversation: "c", answer: "a" } }],
    dismiss: async (id: string) => void dismissed.push(id),
    response: async ({ onEnd }: any) => {
      onEnd({ id: "r", status: "completed" })
      return events(delta({ content: "one two" }), "[DONE]")
    }
  }
  let offline = true
  const load = async () => (offline ? Promise.reject(new Error("offline")) : { giveUp, replay })
  const page = openPage(store, core, runs, { locks: lockManager().of({}) }, await store.loadChats(), () => {}, load)
  const answer = () => page.chat.messages[1]
  for (const text of ["one ", "one two"]) {
    await page.collect()
    do await turns(20)
    while (page.live.size)
    expect([answer().text, answer().pending, dismissed.length > 0]).toEqual([text, undefined, !offline])
    offline = false
  }
})

test("a tab that waits for another's reply has its turn once that is saved", async () => {
  databases = new FakeDatabases()
  globals({ indexedDB: databases, localStorage: new MemoryStorage() })
  await saving.startSaving([chatOf([{ id: "q", role: "user", text: "hi", parent: null }])])
  const { store } = scripts[0]!
  const slow = { ...store, saveChat: (chat: any) => turns(40).then(() => store.saveChat(chat)) }
  const runs = {
    supported: async () => true,
    dismiss: async () => {},
    response: async () => events(delta({ content: "whole" }), "[DONE]")
  }
  const locks = lockManager()
  const page = openPage(slow, core, runs, { locks: locks.of({}) }, await store.loadChats(), () => {})
  void page.reply(page.chat, { id: "m" })
  const [name] = (await locks.of({}).query()).held.map((lock) => lock.name)
  const texts = await new Promise(
    (resolve) =>
      void locks.of({}).request(name!, () =>
        resolve(
          databases
            .rows(DATABASE, "chats")
            .get("c")
            .messages.map((m: any) => m.text)
        )
      )
  )
  expect(texts).toEqual(["hi", "whole"])
})

const SEEDS = 200
test("whichever tab follows a reply, and whatever ends it, no words of it are lost", async () => {
  const seen = { whole: 0, stopped: 0, left: 0 }
  // The same seed does the same each time.
  let now = Date.now()
  spyOn(Date, "now").mockImplementation(() => now++)
  for (let seed = 1; seed <= SEEDS; seed++) {
    const next = random(seed)
    const upTo = (most: number) => Math.floor(next() * (most + 1))
    databases?.drop(true)
    databases = new FakeDatabases()
    const server = gateway(() => turns(upTo(12)), next)
    globals({ indexedDB: databases, localStorage: new MemoryStorage(), fetch: server.fetch })
    await saving.startSaving([chatOf([{ id: "q", role: "user", text: "hi", parent: null }])])
    const locks = lockManager()
    const said: Array<string> = []
    const stopped = new Map<string, string>()
    // In half of the runs the first tab is slow to save.
    const slow = [next() < 0.5 ? 60 : 0, 0]
    const open = async (i: number) => {
      const { store, runs } = scripts[i]!
      const tab = { i, left: false, saves: 0, page: undefined as any }
      const slowly = {
        ...store,
        saveChat: async (chat: any) => {
          tab.saves++
          await turns(upTo(slow[i]!))
          return (tab.left ? never : store.saveChat(chat)).finally(() => tab.saves--)
        }
      }
      const here = (module: any) => until(() => tab.left, module)
      const navigator = { locks: locks.of(tab) }
      const loaded = await store.loadChats()
      tab.page = openPage(
        here(slowly),
        core,
        here(runs),
        navigator,
        loaded,
        (text: string) => tab.left || said.push(text)
      )
      store.onOtherTab(({ id }: any) => void tab.page.sync(id).catch(() => {}))
      void tab.page.sync("c")
      void tab.page.collect()
      return tab
    }
    const tabs = [await open(0), await open(1)]
    const working = ({ page }: any) => page.live.get("c")
    const runOf = (answer: any) => {
      const places = JSON.parse(localStorage.getItem("localbase.runs.places.v2.ann") ?? "{}")
      return [...server.runs.values()].find(({ id }) => places[id]?.answer === answer.id)
    }
    const goesOn = ({ answer, controller }: any) =>
      !controller.signal.aborted && runOf(answer)?.status === "in_progress"
    const sent = new Set<string>()
    const replies = new Set<string>()
    for (let step = 0; step < 14; step++) {
      const tab = tabs[upTo(1)]!
      const { page } = tab
      const work = working(tab)
      const what = next()
      if (what < 0.45 && !work) {
        const id = `sent${step}`
        sent.add(id)
        core.addMessage(page.chat, { id, role: "user", text: "more" })
        void page.reply(page.chat, { id: "m" })
      } else if (what < 0.55 && work?.answer?.text) {
        stopped.set(work.answer.id, work.answer.text)
        work.controller.abort()
      } else if (what < 0.75 && !tab.saves && (!work || goesOn(work))) {
        // Left where nothing is on its way to be saved, or with a reply that goes on without it.
        if (work) seen.left++
        tab.left = true
        locks.leave(tab)
        tabs[tab.i] = await open(tab.i)
      } else if (what < 0.85) void page.collect()
      await turns(upTo(30))
      for (const t of tabs) if (working(t)?.answer) replies.add(working(t).answer.id)
    }
    // A tab looks again when it is shown.
    for (let round = 0; round < 3; round++) {
      do await turns(80)
      while (tabs.some((tab) => working(tab) || tab.saves) || server.all.some((run) => run.status === "in_progress"))
      for (const { page } of tabs) await page.collect()
    }
    await turns(80)

    const kept = databases.rows(DATABASE, "chats").get("c").messages
    const problems: Array<string> = said.filter((text) => /No such run/.test(text))
    for (const id of sent) if (!kept.some((m: any) => m.id === id)) problems.push(`${id} isn't kept`)
    for (const id of replies) {
      const reply = kept.find((m: any) => m.id === id)
      const start = stopped.get(id)
      if (start !== undefined) {
        if (!reply?.text.startsWith(start)) problems.push(`stopped at "${start}", kept "${reply?.text}"`)
        seen.stopped++
      }
      for (const { page } of tabs) {
        const shown = page.chat.all.find((m: any) => m.id === id)
        if (reply && shown?.text !== reply.text) problems.push(`shown "${shown?.text}", kept "${reply.text}"`)
        if (shown?.pending) problems.push(`"${shown.text}" is still arriving`)
      }
    }
    // Each finished run's reply is there whole.
    const whole = (run: Run) => kept.filter((m: any) => m.text === run.words.join("") && !m.interrupted).length
    for (const run of server.all.filter(({ status }) => status === "completed")) {
      if (whole(run)) seen.whole++
      else
        problems.push(
          `${run.id} finished, and isn't kept: ${JSON.stringify(kept.map((m: any) => [m.text, m.interrupted]))}`
        )
    }
    expect([seed, problems]).toEqual([seed, []])
  }
  // It did look at what it is for.
  expect(Math.min(seen.whole, seen.stopped, seen.left)).toBeGreaterThan(SEEDS / 10)
}, 60_000)
