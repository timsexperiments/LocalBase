// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Chat, past the first reply: leaving and coming back, losing the connection, and the list of chats. */
import { join } from "node:path"
import {
  click,
  fill,
  IS_SENDING,
  type Journey,
  keepChats,
  LAST_REPLY,
  need,
  openNewChat,
  replyIncludes,
  RUN_COUNT,
  sendMessage
} from "./journey.ts"
import type { Tab } from "./tab.ts"

const ADDRESS = "location.pathname + location.search"

/** The fake backend's slow reply is w1 w2 … wN, so a gap or a repeat shows. */
const needWholeReply = async (tab: Tab, words: number) => {
  await tab.until("the whole reply", replyIncludes(`w${words}`), 30_000)
  const reply: string = await tab.evaluate(LAST_REPLY)
  const expected = Array.from({ length: words }, (_, i) => `w${i + 1}`).join(" ")
  need(reply.trim().replace(/\s+/g, " ") === expected, `the reply has gaps or repeats: ${reply}`)
}

const say = async (tab: Tab, text: string) => {
  await sendMessage(tab, `fake:reply Answer to ${text}`)
  await tab.until("the reply", `(${replyIncludes(`Answer to ${text}`)}) && !(${IS_SENDING})`)
}

const TALK = `[...document.querySelectorAll("[data-messages] article")].map((a) => a.textContent.replace(/\\s+/g, " ").trim())`
const EDIT = "[aria-label='Edit your message']"

const PERSON = "document.documentElement.dataset.person"
/** Where up to 30 chats were kept before they moved to IndexedDB. */
const OLD_CHATS = `"localbase.chat.history.v2." + ${PERSON}`
/** The saved chats. Looking must not create the database: Chat would then find it without its stores. */
const SAVED = `new Promise((resolve, reject) => {
  const opening = indexedDB.open("localbase.chats." + ${PERSON});
  let isNew = false;
  opening.onupgradeneeded = () => { isNew = true; opening.transaction.abort(); };
  opening.onerror = () => isNew ? resolve([]) : reject(opening.error);
  opening.onsuccess = () => {
    const reading = opening.result.transaction("chats").objectStore("chats").getAll();
    reading.onsuccess = () => { opening.result.close(); resolve(reading.result); };
  };
})`
const SAVED_IDS = `${SAVED}.then((chats) => chats.map((c) => c.id))`
const savedText = async (tab: Tab) => JSON.stringify(await tab.evaluate(SAVED))
/** Puts a chat in the database as another version of LocalBase would have. */
const putSaved = (chat: object) => `new Promise((resolve, reject) => {
  const opening = indexedDB.open("localbase.chats." + ${PERSON});
  opening.onsuccess = () => {
    const writing = opening.result.transaction("chats", "readwrite");
    writing.objectStore("chats").put(${JSON.stringify(chat)});
    writing.oncomplete = () => { opening.result.close(); resolve(true); };
    writing.onabort = () => reject(writing.error);
  };
})`
const DRAWER = "#chat-drawer"
const chatRow = (title: string) =>
  `[...document.querySelectorAll("${DRAWER} .chat-row")].find((r) => r.querySelector(".chat-row-title").textContent === ${JSON.stringify(title)})`

const openMenu = async (tab: Tab, title: string) => {
  await tab.evaluate(`${chatRow(title)}.querySelector(".chat-row-more").click()`)
  await tab.until("the chat's menu", `document.querySelector("[data-options-list]").checkVisibility()`)
}

/** Presses a character with what the browser's own shortcuts on this computer use beside it. */
const shortcut = (key: string, withCommand: boolean) => `(() => {
  const command = ${withCommand} && (/Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true });
  const event = new KeyboardEvent("keydown", { key: "${key}", bubbles: true, cancelable: true, ...command });
  (document.activeElement ?? document.body).dispatchEvent(event);
  return event.defaultPrevented;
})()`

const savedChat = (id: string, title: string, text: string) => ({
  id,
  title,
  workspace: "chat",
  mode: "llm",
  model: "m",
  messages: [{ id: `${id}-1`, role: "user", text }]
})

const rename = async (tab: Tab, name: string) => {
  await tab.evaluate(click("[data-rename]"))
  await tab.until("the name to change", `!!document.querySelector("#rename-input")?.checkVisibility()`)
  await tab.evaluate(`${fill("#rename-input", name)}; document.querySelector("[data-rename-form]").requestSubmit()`)
  await tab.until("the new name", `document.querySelector("#chat-title").textContent === ${JSON.stringify(name)}`)
}
/** Edits the chat's first message, so what is sent doesn't follow a question another tab is still answering. */
const editFirst = async (tab: Tab) => {
  await tab.evaluate(click(EDIT))
  await tab.until("the message to edit", `!document.querySelector("[data-editing]").hidden`)
}
const replyEnded = `!(${IS_SENDING})`
const isSaved = (text: string) => `${SAVED}.then((chats) => JSON.stringify(chats).includes(${JSON.stringify(text)}))`

/** Chat in two tabs: what one does must not undo what the other did. */
const TWO_TABS: ReadonlyArray<Journey> = [
  {
    name: "two tabs in one chat: a message, a name and a pin given in one outlive a long reply in the other",
    run: async ({ tab: a }) => {
      await keepChats(a, true)
      await openNewChat(a)
      await say(a, "the start")
      const chat: string = await a.evaluate(ADDRESS)
      await a.withTabBeside(async (b) => {
        await b.open(chat)
        await b.until("the chat", replyIncludes("Answer to the start"))
        // The fake backend answers one at a time, so this reply is held back until the first tab is done.
        const { promise: firstTabIsDone, resolve: goOn } = Promise.withResolvers<void>()
        const letThrough = await b.intercept("*/_localbase/runs/v1/chat/completions", async () => {
          await firstTabIsDone
          return undefined
        })
        await sendMessage(b, "fake:slow 20")
        await b.until("the reply to be awaited", IS_SENDING)
        await editFirst(a)
        await say(a, "the first tab")
        await rename(a, "Named in the first tab")
        await a.evaluate(click("[data-chat-menu]"))
        await a.until("the chat's menu", `document.querySelector("[data-option-pin]").checkVisibility()`)
        await a.evaluate(click("[data-option-pin]"))
        await a.open("/app/models")
        need(await b.evaluate(IS_SENDING), "the second tab's reply ended before the first tab was done")
        goOn()
        await needWholeReply(b, 20)
        await b.until("the reply to end", replyEnded)
        await letThrough()
        await b.until("the whole reply to be saved", isSaved("w20"))
        const kept = await savedText(b)
        need(kept.includes("fake:reply Answer to the first tab"), "the first tab's message is gone")
        need(/"text":"Answer to the first tab/.test(kept), "the first tab's answer is gone")
        await b.open(chat)
        const title = await b.evaluate(`document.querySelector("#chat-title").textContent`)
        need(title === "Named in the first tab", `the chat is now named ${title}`)
        need(
          (await b.evaluate(SAVED)).some((c: { pinned?: boolean }) => c.pinned),
          "the pin is gone"
        )
      })
      await keepChats(a, false)
    }
  },
  {
    name: "two tabs replying in one chat: both whole replies are there after a reload",
    run: async ({ tab: a }) => {
      await keepChats(a, true)
      await openNewChat(a)
      await say(a, "the start")
      const chat: string = await a.evaluate(ADDRESS)
      await a.withTabBeside(async (b) => {
        await b.open(chat)
        await b.until("the chat", replyIncludes("Answer to the start"))
        await editFirst(b)
        await sendMessage(a, "fake:slow 60")
        await a.until("the first reply to start", replyIncludes("w3 "))
        // The fake backend answers one at a time: this one ends last, with a copy from before the other ended.
        await sendMessage(b, "fake:slow 100")
        await needWholeReply(a, 60)
        await a.until("the first reply to end", replyEnded)
        need(await b.evaluate(IS_SENDING), "the second reply ended too early to show anything")
        await needWholeReply(b, 100)
        await b.until("the second reply to end", replyEnded)
        await b.until("the second reply to be saved", isSaved("w100"))
        for (const page of [a, b]) {
          await page.open(chat)
          await page.until("the chat", `document.querySelectorAll("[data-messages] article").length > 1`)
          const replies: Array<string> = []
          for (const step of ["", "-1", "1"]) {
            if (step) await page.evaluate(`document.querySelector("[data-step='${step}']:enabled")?.click()`)
            replies.push(await page.evaluate(LAST_REPLY))
          }
          need(replies.some((r) => r.includes("w100")) && replies.some((r) => /w60\s*$/.test(r)), `replies: ${replies}`)
        }
      })
      await keepChats(a, false)
    }
  },
  {
    name: "saving turned on in another tab, then a backup restored: the newer messages stay",
    run: async ({ tab: a, dir }) => {
      await keepChats(a, false)
      await openNewChat(a)
      await say(a, "the early question")
      await a.withTabBeside(async (b) => {
        await keepChats(b, true)
        await say(a, "the later question")
        const file = join(dir, "empty-backup.json")
        await Bun.write(file, '{"app":"localbase","kind":"chats","version":1,"chats":[],"files":[]}')
        await a.open("/app/settings")
        await a.chooseFile("[data-history-restore-file]", file)
        await a.until(
          "the end of restoring",
          `/Restored/.test(document.querySelector("[data-history-status]").textContent)`
        )
        const kept = await savedText(a)
        need(kept.includes("Answer to the early question"), "the chat was not saved")
        need(kept.includes("Answer to the later question"), "the later messages are gone")
      })
      await keepChats(a, false)
    }
  },
  {
    name: "saving turned off in another tab: a removed chat doesn't come back, and Clear leaves this tab's own",
    run: async ({ tab: a }) => {
      await keepChats(a, false)
      await openNewChat(a)
      await say(a, "to be removed")
      const chat: string = await a.evaluate(ADDRESS)
      const listed = (text: string) =>
        `document.querySelector("${DRAWER} [data-conversations]").textContent.includes("${text}")`
      await a.withTabBeside(async (b) => {
        await keepChats(b, true)
        await b.until("this tab's chat to be saved", isSaved("to be removed"))
        await keepChats(b, false)
        for (const address of [chat, "/app/chat"]) {
          await a.open(address)
          await a.evaluate(click("[data-open-drawer]"))
          need(!(await a.evaluate(listed("to be removed"))), "the removed chat is back")
        }
        need((await savedText(a)) === "[]", "the removed chat is on the device")

        await openNewChat(a)
        await say(a, "only here")
        await b.open("/app/settings")
        await b.evaluate(click("[data-history-clear]"))
        await b.until(
          "the end of clearing",
          `/cleared/.test(document.querySelector("[data-history-status]").textContent)`
        )
        await a.evaluate(click("[data-open-drawer]"))
        need(await a.evaluate(listed("only here")), "Clear in another tab emptied this tab's list")
        await a.open("/app/chat")
        await a.evaluate(click("[data-open-drawer]"))
        await a.until("this tab's chat after a reload", listed("only here"))
      })
    }
  }
]

const ARRIVING = `document.querySelector("[data-messages]").textContent.includes("arriving in another tab")`
const AGAIN = `!!document.querySelector("[data-messages] article:last-child [aria-label^='Try again']")`

/** A reply that another tab is getting. */
const OTHER_TAB_REPLIES: ReadonlyArray<Journey> = [
  {
    name: "a reply that another tab is getting is said to be arriving there, and is shown when it lands",
    run: async ({ tab: a }) => {
      await keepChats(a, true)
      await openNewChat(a)
      await say(a, "the start")
      const chat: string = await a.evaluate(ADDRESS)
      await a.withTabBeside(async (b) => {
        await b.open(chat)
        await b.until("the chat", replyIncludes("Answer to the start"))
        await sendMessage(b, "fake:slow 60")
        await a.until("a word about where the reply arrives", ARRIVING, 2500)
        need(!(await a.evaluate(AGAIN)), "Try again is offered for a reply that is arriving")
        await needWholeReply(a, 60)
        need(!(await a.evaluate(ARRIVING)), "the reply is there, and still said to be arriving")
      })
      await keepChats(a, false)
    }
  },
  {
    name: "a reply is whole in both tabs when the one that got it is slow to save it and its run is gone",
    run: async ({ tab: a }) => {
      await keepChats(a, true)
      await openNewChat(a)
      await say(a, "the start")
      const chat: string = await a.evaluate(ADDRESS)
      await a.withTabBeside(async (b) => {
        await b.open(chat)
        await b.until("the chat", replyIncludes("Answer to the start"))
        const later = (ms: number) => () => Bun.sleep(ms).then(() => undefined)
        const stops = [
          await a.intercept("*/_localbase/runs/run*", later(80)),
          await b.intercept("*/_localbase/runs/*/events", later(250))
        ]
        await sendMessage(a, "fake:slow 20")
        await b.until("a word about where the reply arrives", ARRIVING, 4000)
        await a.evaluate(`{
          const put = IDBObjectStore.prototype.put
          IDBObjectStore.prototype.put = function (value) {
            for (const end = performance.now() + 150; performance.now() < end; );
            return put.call(this, value)
          }
        }`)
        await a.until("the reply to end", replyEnded)
        await needWholeReply(b, 20)
        await Bun.sleep(800) // for what the other tab may still do to it
        await needWholeReply(a, 20)
        await needWholeReply(b, 20)
        const [saved] = await a.evaluate(SAVED)
        const { text, interrupted } = saved.messages.at(-1)
        need(text.trim().endsWith("w20") && !interrupted, `saved: ${JSON.stringify(saved.messages.at(-1))}`)
        const said = await b.evaluate(`document.querySelector("[data-error-box]").textContent`)
        need(said === "", `the other tab says: ${said}`)
        for (const stop of stops) await stop()
      })
      await keepChats(a, false)
    }
  },
  {
    name: "a reply whose tab is closed goes on in the tab that is left",
    run: async ({ tab: a }) => {
      await keepChats(a, true)
      for (const openedFirst of [true, false]) {
        let chat = ""
        await a.withTabBeside(async (b) => {
          await openNewChat(b)
          await say(b, "the start")
          await sendMessage(b, "fake:slow 100")
          await b.until("the reply to start", replyIncludes("w3 "))
          chat = await b.evaluate(ADDRESS)
          if (!openedFirst) return
          await a.open(chat)
          await a.until("a word about where the reply arrives", ARRIVING, 2500)
        })
        // Else it is opened while the other tab is closing.
        if (!openedFirst) await a.open(chat)
        await needWholeReply(a, 100)
      }
      await keepChats(a, false)
    }
  },
  {
    name: "a chat deleted in another tab and then restored is listed here again, and goes on being saved",
    run: async ({ tab: a, dir }) => {
      await keepChats(a, true)
      await openNewChat(a)
      await say(a, "a lamp")
      const chat: string = await a.evaluate(ADDRESS)
      const file = join(dir, "one-chat.json")
      const chats = await a.evaluate(SAVED)
      await Bun.write(file, JSON.stringify({ app: "localbase", kind: "chats", version: 1, chats, files: [] }))
      const title = "fake:reply Answer to a lamp"
      await a.withTabBeside(async (b) => {
        await b.open(chat)
        await b.until("the chat", replyIncludes("Answer to a lamp"))
        await b.evaluate(click("[data-open-drawer]"))
        await a.evaluate(click("[data-open-drawer]"))
        await openMenu(a, title)
        await a.evaluate(click("[data-option-delete]"))
        await a.evaluate(click("[data-option-confirm]"))
        await b.until("the chat to go here too", `!${chatRow(title)}`)
        await a.open("/app/settings")
        await a.chooseFile("[data-history-restore-file]", file)
        await b.until("the chat to be back", `!!${chatRow(title)}`)
        await b.evaluate(`${chatRow(title)}.querySelector("a").click()`)
        await say(b, "after the restore")
        await b.until("the message to be saved", isSaved("Answer to after the restore"))
      })
      await keepChats(a, false)
    }
  }
]

/** What went wrong with storage must not cost a chat. */
const STORAGE: ReadonlyArray<Journey> = [
  {
    name: "messages sent while the device is full outlive reloads, and are saved once there is room",
    run: async ({ tab }) => {
      await keepChats(tab, true)
      await openNewChat(tab)
      await say(tab, "the start")
      const chat: string = await tab.evaluate(ADDRESS)
      const makeRoom = await tab.beforeEachPage(
        `IDBObjectStore.prototype.put = () => { throw new DOMException("Full for a test.", "QuotaExceededError"); }`
      )
      try {
        await tab.open(chat)
        await say(tab, "the first while full")
        await tab.open(chat)
        await tab.until("the first message after a reload", replyIncludes("Answer to the first while full"))
        await say(tab, "the second while full")
      } finally {
        await makeRoom()
      }
      for (const time of ["first", "second"]) {
        await tab.open(chat)
        await tab.until(`the chat, the ${time} time`, replyIncludes("Answer to the second while full"))
        const talk = (await tab.evaluate(TALK)).join(" / ")
        for (const text of ["the start", "the first while full", "the second while full"])
          need(talk.split(`fake:reply Answer to ${text}`).length === 2, `"${text}" isn't there once: ${talk}`)
      }
      need((await savedText(tab)).includes("Answer to the first while full"), "the first message is not on the device")
      await keepChats(tab, false)
    }
  },
  {
    name: "with the device full, Chat says that files aren't kept, and says so when this tab fills up too",
    run: async ({ tab, dir }) => {
      await keepChats(tab, true)
      const says = (text: string) =>
        `document.querySelector("[data-error-box]").textContent.includes(${JSON.stringify(text)})`
      const file = join(dir, "note.txt")
      await Bun.write(file, "a note")
      await openNewChat(tab)
      await tab.evaluate(
        `IDBObjectStore.prototype.put = () => { throw new DOMException("Full.", "QuotaExceededError") }`
      )
      await say(tab, "a first")
      await tab.until("a word about this tab", says("It is kept until this tab closes."))
      await tab.chooseFile("[data-attach-input]", file)
      await tab.until("the file", `!!document.querySelector("[data-attachments] li")`)
      // The fake backend answers a message with a file in words of its own.
      await sendMessage(tab, "What does it say?")
      await tab.until("a word about the file", says("its files go when you leave this page"))
      await tab.until("the reply to end", `(${replyIncludes("hello from")}) && ${replyEnded}`)
      // Its last save goes on after that. Were the tab to fill up first, that save would say so, the next message
      // would clear it, and Chat doesn't say the same thing twice.
      await tab.until(
        "the reply in this tab's copy",
        `Object.entries(sessionStorage).some(([key, value]) => /chat[.]tab/.test(key) && value.includes("hello from"))`
      )

      await tab.evaluate(`Storage.prototype.setItem = () => { throw new DOMException("Full.", "QuotaExceededError") }`)
      await say(tab, "a second")
      await tab.until("a word about the message", says("could not be kept"))
      await tab.evaluate(click(".chat-head [data-new-chat]"))
      await tab.until("an empty chat", `document.querySelectorAll("[data-messages] article").length === 0`)
      need(!(await tab.evaluate(says("could not be kept"))), "the word about one chat stays over the next")
      await say(tab, "another chat")
      await tab.until("a word about the other chat", says("This chat could not be kept"))
      await tab.open("/app/models")
      await keepChats(tab, false)
    }
  },
  {
    name: "a tab on another page lets go of its copy of a chat that is deleted elsewhere",
    run: async ({ tab: a }) => {
      await keepChats(a, true)
      await openNewChat(a)
      await say(a, "a lamp")
      const chat: string = await a.evaluate(ADDRESS)
      const copy = `Object.entries(sessionStorage).some(([key, value]) => /chat[.]tab/.test(key) && value.includes("a lamp"))`
      await a.evaluate(`IDBObjectStore.prototype.put = () => { throw new DOMException("Full.", "QuotaExceededError") }`)
      await say(a, "while it is full")
      await a.until("this tab's copy", copy)
      await a.open("/app/models")
      await a.withTabBeside(async (b) => {
        await b.open(chat)
        await b.until("the chat", replyIncludes("Answer to a lamp"))
        need(await a.evaluate(copy), "the copy went before the chat did")
        await b.evaluate(click("[data-chat-menu]"))
        await b.until("the chat's menu", `document.querySelector("[data-option-delete]")?.checkVisibility()`)
        await b.evaluate(click("[data-option-delete]"))
        await b.evaluate(click("[data-option-confirm]"))
        await a.until("the copy to go", `!${copy}`)
      })
      await keepChats(a, false)
    }
  },
  {
    name: "a reply of endless quotes, or one that can't be shown at all, takes neither its chat nor the list with it",
    run: async ({ tab }) => {
      await keepChats(tab, true)
      const id = crypto.randomUUID()
      const chat = savedChat(id, "Endless quotes", "Go deep")
      const reply = { id: `${id}-2`, role: "assistant", text: `${">".repeat(10_000)} the bottom` }
      const good = { id: `${id}-3`, role: "assistant", text: "All is well" }
      await tab.evaluate(putSaved({ ...chat, messages: [...chat.messages, reply, good] }))
      const whole = `(() => {
        const said = document.querySelector("[data-messages]").textContent;
        return said.includes("Go deep") && said.includes("the bottom") && said.includes("All is well") && !!${chatRow("Endless quotes")};
      })()`
      await tab.open(`/app/chat?conversation=${id}`)
      await tab.until("the chat and its row", whole)
      // Whatever else may go wrong with one reply.
      const repair = await tab.beforeEachPage(
        `{ const make = document.createElement; document.createElement = function (tag) {
          if (tag === "blockquote" || tag === "details") throw new RangeError("Broken for a test.");
          return make.apply(this, arguments);
        }; }`
      )
      try {
        await tab.open(`/app/chat?conversation=${id}`)
        await tab.until("the words of a reply that can't be shown", whole)
      } finally {
        await repair()
      }
      await openNewChat(tab)
      await sendMessage(tab, `fake:reply ${">".repeat(3000)} live`)
      await tab.until("the new reply", `(${replyIncludes("live")}) && !(${IS_SENDING})`)
      await keepChats(tab, false)
    }
  },
  {
    name: "a chat from a later version is left as it is, and a message sent at its address starts another",
    run: async ({ tab }) => {
      await keepChats(tab, true)
      const id = crypto.randomUUID()
      await tab.evaluate(putSaved({ v: 99, id, title: "From the future", secret: "still here" }))
      await tab.open(`/app/chat?conversation=${id}`)
      await tab.until(
        "a word about it",
        `/Nothing was removed/.test(document.querySelector("[data-error-box]").textContent)`
      )
      await say(tab, "a new question")
      await tab.until("the new chat to be saved", isSaved("Answer to a new question"))
      need((await savedText(tab)).includes("still here"), "the unreadable chat was written over")
      need(!(await tab.evaluate(ADDRESS)).includes(id), "the new chat has the unreadable one's id")
      await keepChats(tab, false)
    }
  },
  {
    name: "chats an older version saved can be opened also when the browser's storage is full",
    run: async ({ tab }) => {
      await keepChats(tab, false)
      const list = JSON.stringify([savedChat("full", "Kept when full", "Is there room?")])
      await tab.evaluate(`(() => {
        localStorage.setItem(${OLD_CHATS}, ${JSON.stringify(list)});
        for (let size = 4_000_000; size >= 1; ) {
          try { localStorage.setItem("filler" + localStorage.length, "x".repeat(size)); }
          catch { size = Math.floor(size / 2); }
        }
        return true;
      })()`)
      try {
        for (const time of ["first", "second"]) {
          await tab.open("/app/chat?new=1")
          await tab.evaluate(click("[data-open-drawer]"))
          await tab.until(`the chat, the ${time} time`, `!!${chatRow("Kept when full")}`)
        }
      } finally {
        await tab.evaluate(
          `Object.keys(localStorage).filter((k) => k.startsWith("filler")).forEach((k) => localStorage.removeItem(k))`
        )
      }
      await keepChats(tab, false)
    }
  },
  {
    name: "when saved chats can't be opened, new ones last until the tab closes, and are saved once they can",
    run: async ({ tab }) => {
      await keepChats(tab, true)
      const repair = await tab.beforeEachPage(
        `IDBFactory.prototype.open = () => { throw new DOMException("Broken for a test.", "UnknownError"); }`
      )
      try {
        await openNewChat(tab)
        await say(tab, "a question in bad times")
        await openNewChat(tab)
        await say(tab, "another one")
        await tab.open("/app/chat")
        await tab.evaluate(click("[data-open-drawer]"))
        for (const question of ["a question in bad times", "another one"])
          await tab.until(
            "the chat after a reload",
            `document.querySelector("${DRAWER}").textContent.includes("${question}")`
          )
        await tab.until(
          "the reason",
          `document.querySelector("[data-error-box]").textContent.includes("Broken for a test.")`
        )
      } finally {
        await repair()
      }
      await tab.open("/app/chat")
      await tab.until("the first chat to be saved", isSaved("a question in bad times"))
      await tab.until("the second chat to be saved", isSaved("another one"))
      await keepChats(tab, false)
    }
  }
]

export const CHAT_JOURNEYS: ReadonlyArray<Journey> = [
  ...TWO_TABS,
  ...OTHER_TAB_REPLIES,
  ...STORAGE,
  {
    name: "leaving in mid-reply: a link leads back, and the whole reply is there",
    run: async ({ tab }) => {
      await openNewChat(tab)
      const runs = await tab.evaluate(RUN_COUNT)
      await sendMessage(tab, "fake:slow 200")
      await tab.until("the reply to start", replyIncludes("w3 "))
      await tab.open("/app/models")
      const pill = `document.querySelector("[data-run-pill=dock]:not([hidden])")?.getAttribute("href")`
      await tab.open(await tab.until("the link to the running chat", pill))
      await needWholeReply(tab, 200)
      await tab.until("the finished run to be cleared", `${RUN_COUNT}.then((n) => n === ${runs})`)
    }
  },
  {
    name: "a dropped connection in mid-reply resumes without losing or repeating a word",
    run: async ({ tab }) => {
      await openNewChat(tab)
      await sendMessage(tab, "fake:slow 150")
      await tab.until("the reply to start", replyIncludes("w3 "))
      await tab.setOffline(true)
      await Bun.sleep(1500)
      await tab.setOffline(false)
      await needWholeReply(tab, 150)
    }
  },
  {
    name: "a draft and its chat are still there after leaving the page",
    run: async ({ tab }) => {
      await openNewChat(tab)
      await say(tab, "a kept chat")
      await tab.evaluate(fill("#chat-input", "half a thought"))
      const chat = await tab.evaluate("location.pathname + location.search")
      await tab.open("/app/studio")
      await tab.open(chat)
      await tab.until("the draft", `document.querySelector("#chat-input").value === "half a thought"`)
      await tab.until("the chat", replyIncludes("Answer to a kept chat"))
      await tab.evaluate(fill("#chat-input", ""))
    }
  },
  {
    name: "Markdown in a reply renders as blocks and fits a phone",
    run: async ({ tab }) => {
      await tab.setScreen(360)
      await openNewChat(tab)
      const longWord = "x".repeat(160)
      const columns = ["one", "two", "three", "four"].map((n) => `a wide column ${n}`)
      await sendMessage(
        tab,
        [
          "fake:reply Intro:",
          "- one\n- two",
          `\`\`\`js\nconst value = ${longWord}\n\`\`\``,
          `| ${columns.join(" | ")} |\n|---|---|---|---|\n| 1 | 2 | 3 | 4 |`,
          `\`code\` and [a link](https://example.com) ${longWord} end`
        ].join("\n\n")
      )
      await tab.until("the reply", `(${replyIncludes("end")}) && !(${IS_SENDING})`)
      const missing = await tab.evaluate(
        `["li + li", "pre", "table", ":not(pre) > code", "a[href='https://example.com']"].filter((s) => !document.querySelector("[data-messages] article:last-child .reply").querySelector(s))`
      )
      need(missing.length === 0, `not rendered: ${missing}`)
      const wider = `["html", "#chat-log"].filter((s) => { const e = document.querySelector(s); return e.scrollWidth > e.clientWidth; })`
      need((await tab.evaluate(wider)).length === 0, "the reply is wider than the screen")
    }
  },
  {
    name: "any message can be edited: Cancel changes nothing, and the original stays as a version",
    run: async ({ tab }) => {
      await openNewChat(tab)
      await say(tab, "one")
      await say(tab, "two")
      const before = await tab.evaluate(TALK)
      await tab.evaluate(fill("#chat-input", "half a thought"))
      const draftIsBack = `document.querySelector("#chat-input").value === "half a thought"`
      await tab.evaluate(click(EDIT))
      const editing = `!document.querySelector("[data-editing]").hidden && document.querySelector("#chat-input").value.endsWith("Answer to one")`
      await tab.until("the first message in the box", editing)
      await tab.evaluate(click("[data-cancel-edit]"))
      await tab.until("the unsent message to come back", draftIsBack)
      need(JSON.stringify(await tab.evaluate(TALK)) === JSON.stringify(before), "Cancel changed the chat")

      await tab.evaluate(click(EDIT))
      await tab.until("the message in the box", editing)
      await say(tab, "three")
      need(await tab.evaluate(draftIsBack), "sending the edit took the unsent message away")
      const talk = async () => (await tab.evaluate(TALK)).join(" / ") as string
      need(!/Answer to (one|two)/.test(await talk()), `the chat now reads: ${await talk()}`)

      await tab.open(await tab.evaluate("location.pathname + location.search"))
      await tab.until("the edited chat", replyIncludes("Answer to three"))
      await tab.evaluate(click("[data-step='-1']"))
      const original = await talk()
      need(/Answer to one.*Answer to two/.test(original), `the original now reads: ${original}`)
      const focus = await tab.evaluate(`document.activeElement?.dataset.step ?? document.activeElement?.outerHTML`)
      need(focus === "1", `after the first version the focus is on ${focus}`)
    }
  },
  {
    name: "Try again keeps the reply there was, also when the new one fails",
    run: async ({ tab }) => {
      await openNewChat(tab)
      await say(tab, "a question")
      const again = click("[aria-label='Try again for this reply']")
      const versions = `document.querySelector("[data-messages] article:last-child .versions")?.textContent ?? ""`
      await tab.evaluate(again)
      await tab.until("a second version", `(${versions}).includes("2 of 2")`)

      const refuse = await tab.intercept("*/_localbase/runs/v1/chat/completions", () => ({
        status: 500,
        body: { error: { message: "Out of order." } }
      }))
      await tab.evaluate(again)
      await tab.until("the failure", `/Out of order/.test(document.querySelector("[data-error-box]").textContent)`)
      await refuse()
      tab.problems.length = 0
      need((await tab.evaluate(versions)).includes("2 of 2"), "a failed retry changed the versions")
      need(await tab.evaluate(replyIncludes("Answer to a question")), "a failed retry took the reply away")
    }
  },
  {
    name: "another chat can be opened and used while a reply arrives, and the reply is found after",
    run: async ({ tab }) => {
      await openNewChat(tab)
      await sendMessage(tab, "fake:slow 200")
      await tab.until("the reply to start", replyIncludes("w3 "))
      const slow: string = await tab.evaluate("location.pathname + location.search")
      await tab.evaluate(click(".chat-head [data-new-chat]"))
      await tab.until("an empty chat", `document.querySelectorAll("[data-messages] article").length === 0`)
      need(!(await tab.evaluate(IS_SENDING)), "Stop is shown in a chat with nothing to stop")
      await tab.evaluate(click("[data-open-drawer]"))
      const dots = `document.querySelectorAll("#chat-drawer .chat-row-dot").length`
      need((await tab.evaluate(dots)) === 1, "the chat that is replying has no dot")
      await tab.evaluate(`${chatRow("fake:slow 200")}.querySelector("a").click()`)
      await tab.until("the reply again", replyIncludes("w3 "))

      // A chat that isn't open after a reload is collected too.
      await tab.open("/app/chat?new=1")
      await tab.evaluate(click("[data-open-drawer]"))
      await tab.until("the reply to end", `${dots} === 0`, 30_000)
      await tab.open(slow)
      await needWholeReply(tab, 200)
    }
  },
  {
    name: "a first reply offers to keep chats, once, and a backup brings them back",
    run: async ({ tab, dir }) => {
      await keepChats(tab, false)
      await tab.evaluate(
        `Object.keys(localStorage).filter((k) => k.includes("chat.offered")).forEach((k) => localStorage.removeItem(k))`
      )
      await openNewChat(tab)
      await say(tab, "a kept one")
      const offer = `[...document.querySelectorAll("[data-error-box] button")].find((b) => b.textContent === "Keep chats on this device")`
      await tab.until("the offer", `!!${offer}`)
      await tab.evaluate(`${offer}.click()`)
      await tab.until("the chat to be saved", `${SAVED_IDS}.then((ids) => ids.length > 0)`)

      await tab.open("/app/settings")
      await tab.evaluate(`(() => {
        const create = URL.createObjectURL.bind(URL);
        URL.createObjectURL = (blob) => (window.backup = blob.text(), create(blob));
        HTMLAnchorElement.prototype.click = () => {};
      })()`)
      await tab.evaluate(click("[data-history-backup]"))
      const said = `document.querySelector("[data-history-status]").textContent`
      await tab.until("the backup", `/Backed up/.test(${said})`)
      const file = join(dir, "backup.json")
      await Bun.write(file, await tab.evaluate("window.backup"))
      await keepChats(tab, false)
      await tab.chooseFile("[data-history-restore-file]", file)
      await tab.until("the chats to come back", `/Restored/.test(${said})`)
      need(
        await tab.evaluate(`document.querySelector("[data-history-toggle]").checked`),
        "restoring didn't turn saving on"
      )
      await openNewChat(tab)
      await tab.evaluate(click("[data-open-drawer]"))
      await tab.until("the restored chat", `document.querySelector("#chat-drawer").textContent.includes("a kept one")`)
      await keepChats(tab, false)
      await openNewChat(tab)
      await say(tab, "again")
      need(!(await tab.evaluate(`!!${offer}`)), "saving was offered twice")
    }
  },
  {
    name: "a dropped or pasted file is attached",
    run: async ({ tab }) => {
      await openNewChat(tab)
      const give = (kind: string, name: string) => `(() => {
        const data = new DataTransfer();
        data.items.add(new File(["hello"], "${name}"));
        const event = ${kind === "paste" ? `new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })` : `new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true })`};
        document.querySelector("${kind === "paste" ? "#chat-input" : "#chat-log"}").dispatchEvent(event);
        return event.defaultPrevented;
      })()`
      const attached = (name: string) => `document.querySelector("[data-attachments]").textContent.includes("${name}")`
      for (const [kind, name] of [
        ["paste", "pasted.txt"],
        ["drop", "dropped.txt"]
      ] as const) {
        need(await tab.evaluate(give(kind, name)), `the browser would handle the ${kind} itself`)
        await tab.until(`the file from the ${kind}`, attached(name))
      }
    }
  },
  {
    name: "a model too big for this computer says so, and offers no retry",
    run: async ({ tab }) => {
      await openNewChat(tab)
      const message = "This model requires about 14.5 GiB of memory, but only 4.7 GiB is available."
      const refusal = { error: { code: "model_too_large", param: "model", message } }
      await tab.evaluate(`window.fetch = async () => new Response(${JSON.stringify(JSON.stringify(refusal))}, {
        status: 422, headers: { "content-type": "application/json" }
      }); true`)
      await sendMessage(tab, "Hello")
      const shown = `document.querySelector("[data-error-box]").textContent`
      await tab.until("the refusal", `${shown}.includes("too big for this computer") && ${shown}.includes("14.5 GiB")`)
      const buttons = await tab.evaluate(
        `[...document.querySelectorAll("[data-error-box] button")].map((b) => b.textContent)`
      )
      need(buttons.join() === "Choose a model,Dismiss", `it offers: ${buttons}`)
    }
  },
  {
    name: "chats an older version saved move over, and can be searched, renamed and deleted from the list",
    run: async ({ tab }) => {
      await keepChats(tab, false)
      const chats = [
        savedChat("lake", "Trip to the lake", "Where should we stop for lunch?"),
        savedChat("soup", "Soup", "How long does barley take?")
      ]
      await tab.evaluate(`localStorage.setItem(${OLD_CHATS}, ${JSON.stringify(JSON.stringify(chats))})`)
      await tab.open("/app/chat?new=1")
      await tab.evaluate(click("[data-open-drawer]"))
      await tab.until("the saved chats", `!!${chatRow("Soup")} && !!${chatRow("Trip to the lake")}`)

      await tab.evaluate(fill(`${DRAWER} [data-search]`, "BARLEY"))
      await tab.until("only the chat about barley", `!!${chatRow("Soup")} && !${chatRow("Trip to the lake")}`)
      await tab.evaluate(fill(`${DRAWER} [data-search]`, ""))
      await tab.until("every chat again", `!!${chatRow("Trip to the lake")}`)

      await openMenu(tab, "Soup")
      await tab.evaluate(click("[data-option-rename]"))
      await tab.evaluate(
        `${fill("#rename-input", "Barley soup")}; document.querySelector("[data-rename-form]").requestSubmit()`
      )
      await tab.until("the new name", `!!${chatRow("Barley soup")}`)

      await openMenu(tab, "Barley soup")
      await tab.evaluate(click("[data-option-delete]"))
      const safeFirst = `!document.querySelector("[data-options-confirm]").hidden && document.activeElement?.hasAttribute("data-option-keep")`
      await tab.until("a question before deleting, on its safe answer", safeFirst)
      await tab.evaluate(click("[data-option-confirm]"))
      await tab.until("the chat to go", `!${chatRow("Barley soup")}`)
      await tab.open("/app/chat?new=1")
      const left: Array<string> = await tab.evaluate(SAVED_IDS)
      need(left.includes("lake") && !left.includes("soup"), `saved chats after deleting one: ${left}`)
      need((await tab.evaluate(`localStorage.getItem(${OLD_CHATS})`)) === null, "the old list is still there")
      await keepChats(tab, false)
      need((await tab.evaluate(SAVED_IDS)).length === 0, "turning saving off kept chats")
    }
  },
  {
    name: "Find opens a chat from another page, and ? lists the shortcuts, but not while typing",
    run: async ({ tab }) => {
      await keepChats(tab, true)
      await openNewChat(tab)
      await say(tab, "where the lantern hangs")
      await tab.open("/app/models")
      need(await tab.evaluate(shortcut("k", true)), "the browser would handle the shortcut itself")
      const focused = `document.activeElement?.getAttribute("role") === "combobox"`
      await tab.until("the Find box, ready to type in", focused)
      const chosen = `document.getElementById(document.activeElement?.getAttribute("aria-activedescendant"))?.textContent ?? ""`
      await tab.evaluate(fill(".finder-input", "lantern hangs"))
      // Found by its text: its name ends before these words.
      await tab.until("the chat", `(${chosen}).includes("Answer to where")`)
      await tab.press("Enter")
      await tab.until("the chat to open", replyIncludes("Answer to where the lantern hangs"))
      await tab.evaluate(click("[data-open-finder]"))
      const pages = `document.getElementById("finder-Pages")?.parentElement.textContent`
      need((await tab.until("the pages", pages)).startsWith("PagesChatModels"), "Find doesn't start with the pages")
      await tab.press("Escape")

      await tab.evaluate(`document.querySelector("#chat-input").focus()`)
      await tab.evaluate(shortcut("?", false))
      await tab.evaluate(`document.activeElement.blur()`)
      need(!(await tab.evaluate(`!!document.querySelector("dialog[open]")`)), "? opened a list over a message")
      await tab.evaluate(shortcut("?", false))
      await tab.until("the shortcuts", `!!document.querySelector("dialog[open] .shortcuts")`)
      await tab.press("Escape")
      await tab.until("the list to close", `!document.querySelector(".shortcuts")`)
      await keepChats(tab, false)
    }
  },
  {
    name: "Esc stops a reply, and Up in an empty box edits the last message",
    run: async ({ tab }) => {
      await openNewChat(tab)
      await sendMessage(tab, "fake:slow 900")
      await tab.until("the reply to start", replyIncludes("w3 "))
      await tab.evaluate(`document.querySelector("#chat-input").focus()`)
      await tab.press("Escape")
      await tab.until("the reply to stop", `!(${IS_SENDING})`, 5000)
      const box = `document.querySelector("#chat-input").value`
      await tab.evaluate(fill("#chat-input", "x"))
      await tab.press("ArrowUp")
      need((await tab.evaluate(box)) === "x", "Up took the place of what was typed")
      await tab.evaluate(fill("#chat-input", ""))
      await tab.press("ArrowUp")
      await tab.until("the last message in the box", `${box} === "fake:slow 900"`)
      await tab.press("Escape")
      await tab.until("the edit to end", `${box} === "" && document.querySelector("[data-editing]").hidden`)
    }
  },
  {
    name: "a chat can be pinned, compacted from its menu, and continued in a new one",
    run: async ({ tab }) => {
      await openNewChat(tab)
      await say(tab, "first")
      await say(tab, "second")
      const from: string = await tab.evaluate(ADDRESS)
      const visible = (option: string) => `document.querySelector("[data-option-${option}]").checkVisibility()`
      await tab.evaluate(click("[data-chat-menu]"))
      await tab.until("the chat's menu, with Compact", visible("compact"))
      await tab.evaluate(click("[data-option-pin]"))
      await tab.evaluate(click("[data-open-drawer]"))
      await tab.until(
        "the chat under Pinned",
        `/^Pinned/.test(document.querySelector("#chat-drawer [data-conversations]").textContent.trim())`
      )
      await tab.evaluate(click("[data-close-drawer]"))

      await tab.evaluate(click("[aria-label='Continue in a new chat']"))
      await tab.until(
        "a new chat",
        `${ADDRESS} !== ${JSON.stringify(from)} && /continued/.test(document.querySelector("#chat-title").textContent)`
      )
      const talk = async () => (await tab.evaluate(TALK)).join(" / ") as string
      need(/first/.test(await talk()) && !/second/.test(await talk()), `the new chat reads: ${await talk()}`)
      await say(tab, "another way")
      await tab.evaluate(click("[data-open-drawer]"))
      await tab.evaluate(`${chatRow("fake:reply Answer to first")}.querySelector("a").click()`)
      await tab.until("the first chat, as it was", replyIncludes("Answer to second"))
      need(!/another way/.test(await talk()), "the first chat changed too")
    }
  },
  {
    name: "on a phone Chat's memory strip is one line, and opens up when memory is short",
    run: async ({ tab }) => {
      await openNewChat(tab)
      const height = `document.querySelector(".chat-strip").getBoundingClientRect().height`
      await tab.until(
        "a strip with nothing to say",
        `!!document.querySelector(".chat-strip :is(.strip-ready, .strip-busy)")`
      )
      const slim: number = await tab.evaluate(height)
      await tab.evaluate(
        `document.dispatchEvent(new CustomEvent("localbase:refused", { detail: { word: "Not enough memory", model: "m" } }))`
      )
      await tab.until(
        "the reason on the strip",
        `document.querySelector(".chat-strip").textContent.includes("Not enough memory")`
      )
      const full: number = await tab.evaluate(height)
      need(slim <= 32 && full > slim + 10, `the strip is ${slim} px, and ${full} px when memory is short`)
    }
  },
  {
    name: "a file stays with a saved chat, and one that wasn't kept doesn't stop the chat",
    run: async ({ tab, dir }) => {
      const file = join(dir, "tides.md")
      await Bun.write(file, "Low tide at noon")
      const askAboutFile = async () => {
        await openNewChat(tab)
        await tab.chooseFile("[data-attach-input]", file)
        await tab.until("the file", `!!document.querySelector("[data-attachments] li")`)
        // The fake backend answers a message with a file in words of its own.
        const answered = replyIncludes("hello from")
        await sendMessage(tab, "What does it say?")
        await tab.until("the reply", `(${answered}) && !(${IS_SENDING})`)
        const chat: string = await tab.evaluate(ADDRESS)
        await tab.open("/app/studio")
        await tab.open(chat)
        await tab.until("the chat", answered)
      }
      const gone = `/can.t see/.test(document.querySelector("[data-messages]").textContent)`
      const bodies: Array<string> = []
      const stop = await tab.intercept("*/_localbase/runs/v1/chat/completions", (body) => {
        bodies.push(body)
        return undefined
      })
      try {
        await keepChats(tab, true)
        await askAboutFile()
        need(!(await tab.evaluate(gone)), "a saved chat lost its file")
        await say(tab, "more")
        need(bodies.at(-1)!.includes("Low tide at noon"), "the file was not sent again after a reload")

        await keepChats(tab, false)
        await askAboutFile()
        await tab.until("a word about the missing file", gone)
        await say(tab, "more without it")
        need(!bodies.at(-1)!.includes("Low tide at noon"), "a file that is gone was sent")
      } finally {
        await stop()
      }
    }
  }
]
