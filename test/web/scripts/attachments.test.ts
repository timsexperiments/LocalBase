// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { script } from "./support.ts"

const { attachmentAccept } = await script("attachments")
const { readAttachments } = await script("chat-files")
const { messageToChat } = await script("chat-core")

const textOnly = { inputs: ["text"] }
const vision = { inputs: ["text", "image"] }
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])
const JPEG = new Uint8Array([255, 216, 255, 224, 0, 16])
const WEBP = new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ")
const file = (name: string, content: string | Uint8Array<ArrayBuffer> = "x") => new File([content], name)

test.each([
  ["a.png", PNG, "image/png"],
  ["a.jpg", JPEG, "image/jpeg"],
  ["a.webp", WEBP, "image/webp"]
])("%s reaches the request as a data: URL", async (name, bytes, type) => {
  const { added: attachments } = await readAttachments([file(name, bytes)], vision, [])
  const [sent] = messageToChat({ id: "1", role: "user", text: "see", attachments })
  expect(sent.content[1].image_url.url).toStartWith(`data:${type};base64,`)
})

test("a text file is sent inline", async () => {
  const { added } = await readAttachments([file("notes.md", "# Hi")], textOnly, [])
  const [attached] = added
  expect(attached).toMatchObject({ kind: "text", name: "notes.md", text: "# Hi" })
})

test.each([
  ["an image for a text model", [file("a.png", PNG)], textOnly, "does not support image"],
  ["a file that only claims to be an image", [file("a.png", "text")], vision, "PNG, JPEG, or WebP"],
  ["an archive", [file("a.zip")], textOnly, "Choose a PDF, a Word, Excel or PowerPoint file"],
  ["an empty file", [file("a.txt", "")], textOnly, "nonempty"],
  ["a text file over 128 KiB", [file("a.txt", "x".repeat(128 * 1024 + 1))], textOnly, "nonempty file under"],
  ["bytes that are not UTF-8", [file("a.txt", new Uint8Array([0xff, 0xfe, 0x41]))], textOnly, "UTF-8"],
  ["a NUL byte", [file("a.txt", "a\0b")], textOnly, "binary"],
  ["five files", [1, 2, 3, 4, 5].map((n) => file(`${n}.txt`)), textOnly, "up to 4"]
])("%s is refused", async (_, files, model, message) => {
  await expect(readAttachments(files, model, [])).rejects.toThrow(message)
})

test("what is kept from earlier messages counts toward the browser's limit", async () => {
  const retained = [{ kind: "image", name: "r.png", size: 1, url: "x".repeat(16 * 1024 * 1024) }]
  await expect(readAttachments([file("a.png", PNG)], vision, [], { retained })).rejects.toThrow("16 MiB")
})

test("the file picker offers what the model reads", () => {
  expect(attachmentAccept(textOnly)).toContain(".pdf,.docx")
  expect(attachmentAccept(textOnly)).not.toContain("image/")
  expect(attachmentAccept(vision)).toContain("image/png")
  expect(attachmentAccept({ inputs: [] })).toBe("")
})

test("of files over 256 KiB of text together, those that fit are attached and the rest named", async () => {
  const files = ["a", "b", "c"].map((n) => file(`${n}.txt`, "x".repeat(100_000)))
  const { added, notes } = await readAttachments(files, textOnly, [])
  expect(added.map((a: { name: string }) => a.name)).toEqual(["a.txt", "b.txt"])
  expect(notes).toEqual(["c.txt wasn’t attached. Text attachments must total 256 KiB or less."])
})
