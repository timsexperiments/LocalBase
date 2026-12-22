// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { script, useGlobals } from "./support.ts"

const person = await script("person")
const chat = await script("chat-core")
const globals = useGlobals()

const signedIn = (id?: string) => globals({ document: { documentElement: { dataset: { person: id } } } })

// Chat and Studio each read the person themselves; they must file one person's things under one key.
test.each(["u_1", undefined])("Chat and Studio agree on who %j is", (id) => {
  signedIn(id)
  expect(person.personKey()).toBe(chat.personKey())
})

test("another person's words leave the tab", () => {
  signedIn("u_1")
  const storage: Record<string, unknown> = {
    "localbase.decisions.v2.u_1": "mine",
    "localbase.decisions.v2.u_2": "theirs",
    "localbase.lab.fill.v2.u_2": "theirs",
    unrelated: "kept"
  }
  Object.defineProperty(storage, "removeItem", { value: (key: string) => delete storage[key] })
  globals({ sessionStorage: storage })
  person.forgetOthers()
  expect(Object.keys(storage)).toEqual(["localbase.decisions.v2.u_1", "unrelated"])
  person.forgetTab()
  expect(Object.keys(storage)).toEqual(["unrelated"])
})
