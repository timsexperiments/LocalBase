// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What Chat checks before it sends, and the copy that continues a chat. */
import { expect, test } from "bun:test"
import { script } from "./support.ts"

const { chatRequestError } = await script("chat-request")
const { continued } = await script("chat-continue")

const model = { inputs: ["text"] }
const says = (id: string, text: string, attachments?: ReadonlyArray<object>) => ({
  ...{ id, role: "user", text },
  ...(attachments === undefined ? {} : { attachments })
})
const picture = { id: "p", kind: "image", name: "a.png", size: 1, url: "data:image/png;base64,AA==" }
const notes = (size: number) => ({ id: "n", kind: "text", name: "a.txt", size, text: "x" })

test.each<[string, ReadonlyArray<object>, string | null]>([
  ["words", [says("1", "hi")], null],
  ["a picture the model can't see", [says("1", "", [picture]), says("2", "hi")], "supports image inputs"],
  ["such a picture that is gone", [says("1", "", [{ ...picture, gone: true }]), says("2", "hi")], null],
  ["too much text in one message", [says("1", "", [notes(200_000), notes(200_000)])], "256 KiB"],
  ["too much in all its files", [says("1", "", [notes(9 << 20)]), says("2", "", [notes(9 << 20)])], "16 MiB"],
  ["too many words", [says("1", "x".repeat(21 << 20))], "too large to send"]
])("a chat with %s is sent, or says why not", (_, messages, problem) => {
  const why = chatRequestError(messages, model)
  if (problem === null) expect(why).toBeNull()
  else expect(why).toContain(problem)
})

test("a chat goes on in a new one with its messages up to a reply, and files of its own", () => {
  const messages = [
    says("1", "first", [{ ...notes(1), stored: true }]),
    { id: "2", role: "assistant", text: "one", pick: "3" },
    says("3", "second")
  ]
  const from = {
    id: "a",
    title: "Talk (continued)",
    model: "m",
    instructions: "Be brief.",
    think: "on",
    messages,
    all: messages
  }
  const compacted = { ...from, compaction: { through: "3", summary: "s" } }
  const empty = () => ({ id: "b", title: "New chat", all: [], messages: [] })
  const chat = continued(compacted, messages[1], empty())
  expect(chat).toMatchObject({ id: "b", title: "Talk (continued)", model: "m", instructions: "Be brief.", think: "on" })
  expect(chat.messages.map((m: { text: string }) => m.text)).toEqual(["first", "one"])
  expect(chat).not.toHaveProperty("compaction")
  const [file] = chat.messages[0].attachments
  expect(file).toMatchObject({ name: "a.txt", text: "x" })
  expect([file.id === "n", "stored" in file]).toEqual([false, false])
  expect(continued(compacted, messages[2], empty()).compaction).toEqual(compacted.compaction)
  expect(messages).toHaveLength(3)
})
