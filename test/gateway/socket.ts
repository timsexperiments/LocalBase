// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A client that writes its request byte by byte, stops part way, or never reads. */
import { afterAll } from "bun:test"
import { connect } from "node:net"
import { chatBody, type Gateway, waitFor } from "./gatewaytest.ts"

export interface Client {
  /** Sends a request's head, its Host added. */
  head(line: string, ...headers: ReadonlyArray<string>): void
  write(bytes: string | Uint8Array): boolean
  /** Writes text again every ms until the connection closes. */
  trickle(text: string, ms: number): void
  /** Writes size bytes as fast as they are taken. */
  pump(size: number): void
  /** Everything received so far. */
  text(): string
  closed(): boolean
  /** The nth answer (0 is the first), once its headers have arrived within ms; status 0 when none has. */
  answer(n?: number, ms?: number): Promise<{ readonly status: number; readonly head: string; readonly body: string }>
  stopReading(): void
  close(): void
}

const open: Array<() => void> = []
afterAll(() => open.splice(0).forEach((close) => close()))

const answersIn = (text: string) => {
  const out: Array<{ status: number; head: string; body: string }> = []
  for (let rest = text; rest.includes("\r\n\r\n");) {
    const split = rest.indexOf("\r\n\r\n")
    const head = rest.slice(0, split).toLowerCase()
    const after = rest.slice(split + 4)
    const status = Number(head.split(" ")[1])
    const length = /\r\ncontent-length: *(\d+)/.exec(head)?.[1]
    const size = length === undefined ? (status === 100 || status === 204 ? 0 : after.length) : Number(length)
    out.push({ status, head, body: after.slice(0, size) })
    rest = after.slice(size)
  }
  return out
}

export const dial = (g: Gateway): Promise<Client> =>
  new Promise((resolve) => {
    let text = ""
    let closed = false
    const timers: Array<ReturnType<typeof setInterval>> = []
    const end = () => {
      closed = true
      timers.splice(0).forEach(clearInterval)
    }
    const sock = connect({ host: "127.0.0.1", port: g.listening.port }, () => {
      const chunk = Buffer.alloc(1 << 16)
      const client: Client = {
        head: (line, ...headers) =>
          void sock.write([`${line} HTTP/1.1`, `Host: 127.0.0.1:${g.listening.port}`, ...headers, "", ""].join("\r\n")),
        write: (bytes) => sock.write(bytes),
        trickle: (s, ms) => void timers.push(setInterval(() => sock.write(s), ms)),
        pump: (size) => {
          for (let left = size; left > 0 && !closed; left -= chunk.length) {
            if (!sock.write(chunk)) return void sock.once("drain", () => client.pump(left - chunk.length))
          }
        },
        text: () => text,
        closed: () => closed,
        answer: async (n = 0, ms = 5000) => {
          await waitFor(ms, () => answersIn(text).length > n || closed)
          return answersIn(text)[n] ?? { status: 0, head: "", body: "" }
        },
        stopReading: () => void sock.pause(),
        close: () => {
          end()
          sock.destroy()
        }
      }
      open.push(client.close)
      resolve(client)
    })
    sock.on("data", (c: Buffer) => (text += c.toString("latin1")))
    sock.on("end", end)
    sock.on("close", end)
    sock.on("error", end)
  })

/** Sends a chat with a key and never reads the answer. */
export const chatAndStopReading = async (g: Gateway, key: string, stream: boolean, content: string) => {
  const c = await dial(g)
  c.stopReading()
  const body = chatBody(content, { stream })
  c.head(
    "POST /v1/chat/completions",
    `Authorization: Bearer ${key}`,
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(body)}`
  )
  c.write(body)
  return c
}
