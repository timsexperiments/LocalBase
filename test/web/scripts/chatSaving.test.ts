// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Keeping chats in the browser: what is written, by which tab, and what is left when a step fails. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { FakeDatabases } from "./fakeDatabase.ts"
import { chatOf, MemoryStorage, script, useGlobals } from "./support.ts"

const core = await script("chat-core")
const store = await script("chat-store")
const saving = await script("chat-saving")
const files = await script("chat-backup")
const globals = useGlobals()

const PERSON = "ann"
const DATABASE = `localbase.chats.${PERSON}`
const OLD = `localbase.chat.history.v2.${PERSON}`
const SAVING = `localbase.chat.saving.v3.${PERSON}`

const page = { documentElement: { dataset: { person: PERSON } } }
let databases: FakeDatabases
let local: MemoryStorage
beforeEach(() => {
  databases = new FakeDatabases()
  local = new MemoryStorage()
  globals({
    indexedDB: databases,
    localStorage: local,
    sessionStorage: new MemoryStorage(),
    document: page,
    BroadcastChannel: class {
      postMessage() {}
      addEventListener() {}
    }
  })
})
afterEach(() => databases.drop(true))

const says = (id: string, role: "user" | "assistant", text: string, more: object = {}) => ({ id, role, text, ...more })
const chat = (id: string, text = "hi", more: object = {}): any =>
  chatOf([says(`${id}-1`, "user", text, { parent: null })], { id, title: id, ...more })
/** What a page has after loading again: another instance of the script, or this one. */
const reload = async (tab = store) => {
  const { chats, ...rest } = await tab.loadChats()
  return { ...rest, chats, ids: chats.map((c: any) => c.id).sort() }
}
const texts = (c: any) => c.all.map((m: any) => m.text)
const oldChat = (id: string, messages: ReadonlyArray<object> = [says(`${id}-1`, "user", `about ${id}`)]) => ({
  id,
  title: id,
  model: "m",
  messages
})
const quota = () => new DOMException("The quota has been exceeded.", "QuotaExceededError")

describe("two tabs with one chat", () => {
  const twoTabs = async () => {
    await saving.startSaving([chat("c")])
    const [a, b] = [await script("chat-store", true), await script("chat-store", true)]
    const open = async (tab: any) => (await tab.loadChats()).chats[0]
    return { a, b, inA: await open(a), inB: await open(b) }
  }

  test("each add to it, also at the same moment, and a name given in one stays", async () => {
    const { a, b, inA, inB } = await twoTabs()
    core.addMessage(inA, says("a", "user", "from A"))
    core.addMessage(inB, says("b", "user", "from B"))
    inA.title = "Named in A"
    core.touch(inA, "title")
    await Promise.all([a.saveChat(inA), b.saveChat(inB)])
    const { chats } = await reload()
    expect(texts(chats[0]).sort()).toEqual(["from A", "from B", "hi"])
    expect(chats[0].title).toBe("Named in A")
    expect(texts(inB)).toHaveLength(3)
  })

  test("both keep theirs when they are the first to, and also when the write before failed", async () => {
    const [a, b] = [await script("chat-store", true), await script("chat-store", true)]
    await Promise.all([a.write([{ chat: chat("a") }], true), b.write([{ chat: chat("b") }], true)])
    expect((await reload()).ids).toEqual(["a", "b"])
    let first = true
    databases.refuse = () => {
      const problem = first ? quota() : undefined
      first = false
      return problem
    }
    const both = [a.saveChat(chat("c")), b.saveChat(chat("d"))]
    expect((await Promise.all(both)).map(({ on }) => on)).toEqual([false, true])
    expect([...databases.rows(DATABASE, "chats").keys()].sort()).toEqual(["a", "b", "d"])
  })

  test("a chat removed in one doesn't come back from the other", async () => {
    const { a, b, inB } = await twoTabs()
    await a.deleteChat("c")
    core.addMessage(inB, says("b", "user", "still here"))
    expect(await b.saveChat(inB)).toEqual({ gone: true })
    const after = await reload()
    expect([after.ids, after.taken.has("c")]).toEqual([[], true])
  })

  test("saving turned off in one is off in the other, and what was removed stays removed", async () => {
    const { b, inB } = await twoTabs()
    await saving.stopSaving()
    expect(await b.saveChat(inB)).toEqual({ gone: true })
    expect(await b.saveChat(chat("new"))).toMatchObject({ on: false, error: undefined })
    expect(databases.rows(DATABASE, "chats").size).toBe(0)
    expect(await reload()).toMatchObject({ saving: false, ids: ["new"] })
  })

  test("saving turned on in one is on in the other at its next message", async () => {
    const [a, b] = [await script("chat-store", true), await script("chat-store", true)]
    const inA = chat("c")
    expect(await a.saveChat(inA)).toMatchObject({ on: false })
    await b.write([], true)
    core.addMessage(inA, says("a", "user", "more"))
    expect(await a.saveChat(inA)).toMatchObject({ on: true })
    expect(sessionStorage.getItem(store.keys().tab)).toBeNull()
    expect(texts((await reload()).chats[0])).toEqual(["hi", "more"])
  })

  test("clearing in one leaves the other's own chats", async () => {
    await store.saveChat(chat("mine"))
    const here = sessionStorage
    globals({ sessionStorage: new MemoryStorage() })
    await saving.clearChats()
    globals({ sessionStorage: here })
    expect((await reload()).ids).toEqual(["mine"])
  })
})

/** Which copy of a reply stays when two meet, whichever way round: the first of each. */
test.each([
  [
    "a whole one, over an empty one that ended later",
    { text: "all of it", at: 1 },
    { text: "", interrupted: true, at: 9 }
  ],
  [
    "a whole one, over a longer part from before its last step",
    { text: "short", at: 9 },
    { text: "a long part", interrupted: true, at: 1 }
  ],
  [
    "the part with more, over one stopped later",
    { text: "one two", interrupted: true, at: 1 },
    { text: "one", interrupted: true, at: 9 }
  ],
  [
    "the one with its reasoning",
    { text: "", reasoning: "hm", at: 1, interrupted: true },
    { text: "", interrupted: true, at: 9 }
  ],
  ["one that is still arriving, over less of it", { text: "one two" }, { text: "one", interrupted: true, at: 9 }],
  ["the later of two whole ones", { text: "b", at: 9 }, { text: "a longer one", at: 1 }],
  ["a stopped one, over the same not yet stopped", { text: "one", interrupted: true, at: 9 }, { text: "one" }]
])("of two copies of a reply it keeps %s", (_, stays, goes) => {
  for (const [mine, theirs] of [
    [stays, goes],
    [goes, stays]
  ]) {
    const here = chatOf([says("a", "assistant", "", { parent: null, ...mine })])
    expect(store.mergeInto(here, chatOf([says("a", "assistant", "", { parent: null, ...theirs })]))).toBe(mine === goes)
    const { text, reasoning, interrupted, at }: any = here.all[0]
    expect({ text, reasoning, interrupted, at }).toEqual({
      reasoning: undefined,
      interrupted: undefined,
      at: undefined,
      ...stays
    } as any)
  }
})

describe("what this tab kept by itself", () => {
  test("goes on any page once its chat is removed in another tab, and nothing else does", async () => {
    await saving.startSaving()
    for (const id of ["removed", "own"]) store.keepInTab(chat(id))
    const here = sessionStorage
    globals({ sessionStorage: new MemoryStorage() })
    await store.deleteChat("removed")
    globals({ sessionStorage: here })
    saving.keepTidy()
    await Bun.sleep(10)
    expect(JSON.parse(here.getItem(store.keys().tab)!).map((c: any) => c.id)).toEqual(["own"])
  })

  test("is said to be without its files", async () => {
    await saving.startSaving()
    databases.refuse = quota
    const file = { id: "f", name: "a.txt", kind: "text", size: 1, text: "x" }
    const withFile = chatOf([says("1", "user", "hi", { parent: null, attachments: [file] })])
    expect(await store.saveChat(withFile)).toMatchObject({ on: false, files: false })
    expect(await store.saveChat(chat("d"))).toMatchObject({ on: false, files: true })
  })

  test("isn't written over newer chats on the device when saving goes on", async () => {
    const c = chat("c")
    await store.saveChat(c)
    const early = sessionStorage.getItem(store.keys().tab)!
    await saving.startSaving()
    core.addMessage(c, says("2", "user", "later"))
    await store.saveChat(c)
    sessionStorage.setItem(store.keys().tab, early)
    await files.restore(new Blob([`{"app":"localbase","kind":"chats","version":1,"chats":[],"files":[]}`]))
    expect(texts((await reload()).chats[0])).toEqual(["hi", "later"])
    expect(sessionStorage.getItem(store.keys().tab)).toBeNull()
  })

  test("is there after a reload while the device's chats can't be opened, and moves there after", async () => {
    await saving.startSaving([chat("saved")])
    databases.drop(true)
    databases.shut = new Error("Broken.")
    for (const id of ["one", "two"]) expect((await store.saveChat(chat(id))).error).toBe(databases.shut)
    const during = await reload()
    expect([during.ids, during.error]).toEqual([["one", "two"], databases.shut])
    databases.shut = undefined
    expect(await reload()).toMatchObject({ ids: ["one", "saved", "two"], saving: true, error: undefined })
  })
})

describe("while the device has no room", () => {
  const send = (c: any, text: string) => {
    core.addMessage(c, says(text, "user", text))
    return store.saveChat(c)
  }

  test("what is sent before and after a reload is shown, and is saved once there is room", async () => {
    await saving.startSaving([chat("c")])
    let [c] = (await reload()).chats
    databases.refuse = quota
    c.title = "Named while full"
    core.touch(c, "title")
    await send(c, "first")
    const during = await reload()
    ;[c] = during.chats
    expect([texts(c), during.saving, during.error.name]).toEqual([["hi", "first"], true, "QuotaExceededError"])
    await send(c, "second")
    databases.refuse = undefined
    for (const _ of [1, 2]) {
      const { chats, error } = await reload()
      expect([texts(chats[0]), chats[0].title, error]).toEqual([
        ["hi", "first", "second"],
        "Named while full",
        undefined
      ])
    }
    expect(sessionStorage.getItem(store.keys().tab)).toBeNull()
  })

  test("this tab's copy only grows, also when the page doesn't know all of it", async () => {
    await saving.startSaving([chat("c")])
    databases.refuse = quota
    for (const text of ["first", "second"]) {
      const c = chat("c")
      const file = { id: `f-${text}`, name: "a.txt", kind: "text", size: 1, text: "x" }
      core.addMessage(c, says(text, "user", text, { attachments: [file] }))
      await store.saveChat(c)
    }
    databases.refuse = undefined
    // A save of another copy brings along what only the tab's has.
    const c = chat("c")
    expect(await store.saveChat(c)).toMatchObject({ on: true, changed: true })
    const [back] = (await reload()).chats
    expect(texts(back).sort()).toEqual(["first", "hi", "second"])
    expect(back.all.flatMap((m: any) => m.attachments ?? []).map((a: any) => a.id)).toEqual(["f-first", "f-second"])
  })

  test("a chat removed meanwhile stays removed", async () => {
    await saving.startSaving([chat("c")])
    const [c] = (await reload()).chats
    databases.refuse = quota
    await send(c, "first")
    databases.refuse = undefined
    await (
      await script("chat-store", true)
    ).transact("readwrite", async ({ chats, gone }: any) => {
      chats.delete("c")
      gone.put({ id: "c" })
    })
    for (const _ of [1, 2]) expect((await reload()).ids).toEqual([])
    expect(sessionStorage.getItem(store.keys().tab)).toBeNull()
  })
})

describe("this tab's copy", () => {
  test("of a chat that was removed with all the others goes too", async () => {
    await store.saveChat(chat("c"))
    const early = sessionStorage.getItem(store.keys().tab)!
    await saving.startSaving()
    await saving.stopSaving()
    sessionStorage.setItem(store.keys().tab, early)
    expect(await reload()).toMatchObject({ ids: [], saving: false })
    expect(sessionStorage.getItem(store.keys().tab)).toBeNull()
  })

  test("stays when saving goes off between the look and the write", async () => {
    await store.saveChat(chat("only here"))
    await store.write([], true)
    databases.meanwhile = () => databases.rows(DATABASE, "meta").delete("saving")
    expect(await reload()).toMatchObject({ ids: ["only here"], saving: false })
    databases.meanwhile = undefined
    expect((await reload()).ids).toEqual(["only here"])
  })

  test.each(["{damaged", "{}", "[5,null]"])("%s doesn't stop a save, on the device or in the tab", async (raw) => {
    sessionStorage.setItem(store.keys().tab, raw)
    expect(await store.saveChat(chat("in the tab"))).toMatchObject({ on: false, error: undefined })
    await saving.startSaving()
    sessionStorage.setItem(store.keys().tab, raw)
    expect(await store.saveChat(chat("on the device"))).toMatchObject({ on: true })
    expect((await reload()).ids).toEqual(["in the tab", "on the device"])
  })

  test("of a chat the device has a copy of that can't be read is shown, and both are left", async () => {
    await saving.startSaving()
    const later = { v: store.FORMAT + 1, id: "c", title: "x" }
    databases.put(DATABASE, "chats", later)
    await store.saveChat(chat("c"))
    for (const _ of [1, 2]) expect(await reload()).toMatchObject({ ids: ["c"], unread: 1 })
    expect(databases.rows(DATABASE, "chats").get("c")).toEqual(later)
  })

  test("that can't be read stays beside a save of the same chat", async () => {
    const later = { v: store.FORMAT + 1, id: "c", title: "x" }
    sessionStorage.setItem(store.keys().tab, JSON.stringify([later]))
    await store.saveChat(chat("c"))
    await saving.startSaving()
    expect(JSON.parse(sessionStorage.getItem(store.keys().tab)!)).toEqual([later])
  })
})

/** A sequence of numbers below 1 that is the same for the same seed. */
const random = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
  return seed / 2_147_483_648
}

const tabStores = [await script("chat-store", true), await script("chat-store", true)]
const SEEDS = 50

test.each(Array.from({ length: 8 }, (_, i) => 1 + i * SEEDS))(
  "whatever two tabs do in a chat, every message is kept and the version controls lead to it: from seed %d",
  async (first) => {
    for (let seed = first; seed < first + SEEDS; seed++) {
      const next = random(seed)
      const pick = (list: ReadonlyArray<any>) => list[Math.floor(next() * list.length)]
      databases.drop(true)
      databases = new FakeDatabases()
      globals({ indexedDB: databases, sessionStorage: new MemoryStorage() })
      await saving.startSaving([chat("c")])
      const tabs: Array<{ store: any; chat: any; answer?: any; instead?: any }> = []
      for (const own of tabStores) tabs.push({ store: own, chat: (await own.loadChats()).chats[0] })
      let count = 0
      const failed = new Set<string>()
      const sent = new Set<string>(["c-1"])
      const add = (c: any, role: "user" | "assistant", text: string) => {
        const m = says(`${role[0]}${++count}`, role, text)
        core.addMessage(c, m)
        sent.add(m.id)
        return m
      }
      const answerIn = (tab: any, instead?: any) => {
        tab.answer = add(tab.chat, "assistant", "")
        tab.answer.pending = true
        tab.instead = instead
      }
      const end = (tab: any, came: boolean) => {
        const { answer, chat: c } = tab
        delete answer.pending
        tab.answer = undefined
        answer.at = Date.now()
        if (came) answer.text = "an answer"
        else {
          failed.add(answer.id)
          core.dropMessage(c, answer, tab.instead)
        }
      }
      for (let step = 0; step < 24; step++) {
        const tab = pick(tabs)
        const { chat: c } = tab
        if (tab.answer) end(tab, next() < 0.5)
        else {
          const line = c.messages
          const what = next()
          if (what < 0.35) {
            add(c, "user", "more")
            answerIn(tab)
          } else if (what < 0.55) {
            core.branchAt(c, pick(line.filter((m: any) => m.role === "user")))
            add(c, "user", "edited")
            answerIn(tab)
          } else if (what < 0.8) {
            const old = line.at(-1).role === "assistant" ? line.at(-1) : undefined
            if (old) core.branchAt(c, old)
            answerIn(tab, old)
          } else core.showVersion(c, pick(core.versionsOf(c, pick(line))))
        }
        // Sometimes a tab hears of the other, and sometimes not.
        if (next() < 0.7) await tab.store.saveChat(c)
        if (next() < 0.5) {
          const other = pick(tabs)
          const { chats, bad } = await other.store.readKept("c")
          expect([seed, bad]).toEqual([seed, []])
          store.mergeInto(other.chat, chats[0])
        }
      }
      for (const tab of tabs) if (tab.answer) end(tab, true)
      for (const tab of [...tabs, ...tabs]) await tab.store.saveChat(tab.chat)
      const kept = (await reload()).chats[0]
      for (const c of [kept, ...tabs.map((tab) => tab.chat)]) {
        const ids = new Set(c.all.map((m: any) => m.id))
        expect([seed, [...sent].filter((id) => !ids.has(id) && !failed.has(id))]).toEqual([seed, []])
        const seen = new Set<string>()
        const look = (line: ReadonlyArray<any>) => {
          for (const m of line) {
            if (seen.has(m.id)) continue
            seen.add(m.id)
            for (const version of core.versionsOf(c, m))
              if (!seen.has(version.id)) {
                core.showVersion(c, version)
                look([...c.messages])
              }
          }
        }
        look([...c.messages])
        expect([seed, [...ids].filter((id: any) => !seen.has(id))]).toEqual([seed, []])
      }
    }
  }
)

describe("the device's chats", () => {
  test("aren't given a database by looking for them", async () => {
    expect(await reload()).toMatchObject({ ids: [], saving: false, error: undefined })
    expect(await saving.saving()).toBe(false)
    await store.saveChat(chat("c"))
    expect(databases.has(DATABASE)).toBe(false)
  })

  test("go on being saved after the browser closed their database", async () => {
    await saving.startSaving()
    databases.drop()
    expect(await store.saveChat(chat("c"))).toMatchObject({ on: true })
    expect((await reload()).ids).toEqual(["c"])
  })

  test("without room, the browser's reason is given and the chat stays in the tab", async () => {
    await saving.startSaving()
    databases.refuse = quota
    const { on, error } = await store.saveChat(chat("c"))
    expect([on, error.message]).toEqual([false, "The quota has been exceeded."])
    expect(sessionStorage.getItem(store.keys().tab)).toContain('"c"')
  })

  test("without room for its files, a chat's words are saved", async () => {
    await saving.startSaving()
    const image = { id: "f", name: "a.png", kind: "image", size: 3, url: "data:image/png;base64,AAAA" }
    let writes = 0
    databases.refuse = () => (++writes === 2 ? quota() : undefined)
    const c = chatOf([says("1", "user", "see", { attachments: [image], parent: null })])
    expect(await store.saveChat(c)).toMatchObject({ on: true, files: false })
    expect(await store.saveChat(c)).toMatchObject({ on: true, files: true })
    const [back] = (await reload()).chats
    await store.loadFiles(back)
    expect(back.all[0].attachments[0].url).toBe(image.url)
  })

  test("one that can't be read is counted, never written over, and its id isn't used again", async () => {
    await saving.startSaving([chat("good")])
    const later = { v: store.FORMAT + 1, id: "later", title: "x" }
    databases.put(DATABASE, "chats", later)
    const { ids, unread, taken } = await reload()
    expect([ids, unread, taken.has("later")]).toEqual([["good"], 1, true])
    expect((await store.saveChat(chat("later"))).error.message).toContain("could not be read")
    expect(databases.rows(DATABASE, "chats").get("later")).toEqual(later)
  })

  test("from the first form of the database are kept", async () => {
    local.setItem(SAVING, "1")
    const opening = databases.open(DATABASE, 1)
    await new Promise<void>((done) => {
      opening.onupgradeneeded = () => {
        opening.result.createObjectStore("chats").put(store.storedChat(chat("c")))
        opening.result.createObjectStore("files").createIndex("chat")
      }
      opening.onsuccess = () => done()
    })
    opening.result.onversionchange = () => opening.result.close()
    expect(await reload()).toMatchObject({ ids: ["c"], saving: true })
  })
})

describe("the list an older version kept", () => {
  test("moves whole, without the empty chats and with any that can't be read left where they were", async () => {
    const bad = { id: "bad", title: 5 }
    local.setItem(OLD, JSON.stringify([oldChat("one"), bad, oldChat("empty", []), oldChat("two")]))
    const { ids, unread, taken, saving: on } = await reload()
    expect([ids, unread, taken.has("bad"), on]).toEqual([["one", "two"], 1, true, true])
    expect(JSON.parse(local.getItem(OLD)!)).toEqual([bad])
    expect(await reload()).toMatchObject({ ids: ["one", "two"], unread: 1 })
  })

  test("moves when localStorage has no room for another word", async () => {
    local.setItem(OLD, JSON.stringify([oldChat("one")]))
    local.setItem = () => {
      throw quota()
    }
    for (const _ of [1, 2]) expect(await reload()).toMatchObject({ ids: ["one"], saving: true, error: undefined })
    expect(local.getItem(OLD)).toBeNull()
  })

  test("is all there after a tab that closed between any two steps", async () => {
    const list = JSON.stringify([oldChat("one"), { id: "bad" }, oldChat("two")])
    let steps = 0
    let stopAt = Infinity
    const step = () => {
      if (++steps >= stopAt) throw new Error("The tab is closed.")
    }
    const { setItem, removeItem } = MemoryStorage.prototype
    const begin = () => {
      databases.drop(true)
      databases = new FakeDatabases()
      databases.refuse = () => (++steps >= stopAt ? new Error("The tab is closed.") : undefined)
      local = new MemoryStorage()
      setItem.call(local, OLD, list)
      local.setItem = (key, value) => (step(), setItem.call(local, key, value))
      local.removeItem = (key) => (step(), removeItem.call(local, key))
      globals({ indexedDB: databases, localStorage: local, sessionStorage: new MemoryStorage() })
      steps = 0
    }
    begin()
    await saving.migrate()
    const all = steps
    expect(all).toBeGreaterThan(3)
    for (let at = 1; at <= all; at++) {
      stopAt = Infinity
      begin()
      stopAt = at
      await saving.migrate().catch(() => {})
      stopAt = Infinity
      expect([at, (await reload()).ids]).toEqual([at, ["one", "two"]])
      expect(JSON.parse(local.getItem(OLD)!)).toEqual([{ id: "bad" }])
    }
  })

  test("without room in the database, it stays and Chat says why", async () => {
    const list = JSON.stringify([oldChat("one")])
    local.setItem(OLD, list)
    databases.refuse = quota
    const { error, saving: on } = await reload()
    expect([error.name, on, local.getItem(OLD)]).toEqual(["QuotaExceededError", false, list])
    databases.refuse = undefined
    expect(await reload()).toMatchObject({ ids: ["one"], saving: true, error: undefined })
  })
})

test("an old chat stays in its list when the database has a copy of it that can't be read", async () => {
  await saving.startSaving()
  const later = { v: store.FORMAT + 1, id: "one", title: "x" }
  databases.put(DATABASE, "chats", later)
  local.setItem(OLD, JSON.stringify([oldChat("one"), oldChat("two")]))
  await reload()
  expect(JSON.parse(local.getItem(OLD)!)).toMatchObject([{ id: "one", messages: [{ text: "about one" }] }])
  expect((await reload()).ids).toEqual(["two"])
})

describe("a backup", () => {
  const backup = (...chats: ReadonlyArray<object>) =>
    new Blob([
      JSON.stringify({ app: "localbase", kind: "chats", version: 1, chats: chats.map(store.storedChat), files: [] })
    ])

  test("says how many chats it couldn't read", async () => {
    await saving.startSaving([chat("good")])
    databases.put(DATABASE, "chats", { id: "bad" })
    globals({ document: { ...page, createElement: () => ({ click() {} }) } })
    expect(await files.backUp()).toEqual({ count: 1, unread: 1 })
  })

  test("brings back a removed chat, and only adds to one that went on", async () => {
    const early = backup(chat("went on"), chat("removed"))
    const c = chat("went on")
    await saving.startSaving([c, chat("removed")])
    core.addMessage(c, says("2", "user", "later"))
    await store.saveChat(c)
    await store.deleteChat("removed")
    expect(await files.restore(early)).toEqual({ added: 1, had: 1 })
    const { chats, ids } = await reload()
    expect(ids).toEqual(["removed", "went on"])
    expect(texts(chats.find((x: any) => x.id === "went on"))).toEqual(["hi", "later"])
  })
})
