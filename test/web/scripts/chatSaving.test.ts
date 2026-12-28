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

let databases: FakeDatabases
let local: MemoryStorage
beforeEach(() => {
  databases = new FakeDatabases()
  local = new MemoryStorage()
  globals({
    indexedDB: databases,
    localStorage: local,
    sessionStorage: new MemoryStorage(),
    document: { documentElement: { dataset: { person: PERSON } } },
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

describe("what this tab kept by itself", () => {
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

describe("a backup", () => {
  const backup = (...chats: ReadonlyArray<object>) =>
    new Blob([
      JSON.stringify({ app: "localbase", kind: "chats", version: 1, chats: chats.map(store.storedChat), files: [] })
    ])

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
