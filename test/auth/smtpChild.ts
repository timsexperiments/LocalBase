// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Run by email.test.ts in its own process, so it can trust a test CA (NODE_EXTRA_CA_CERTS) and so
 * an unhandled error shows up as the process dying: a fake SMTP server with STARTTLS on 127.0.0.1,
 * and one sendEmail to it by IP address. Prints the outcome as JSON.
 *
 * argv: <cert.pem> <key.pem> <ok|stall>
 */
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import * as net from "node:net"
import * as tls from "node:tls"
import { sendEmail, smtpTiming } from "../../src/auth/email.ts"

const [certPath = "", keyPath = "", mode = "ok"] = process.argv.slice(2)
const cert = readFileSync(certPath)
const key = readFileSync(keyPath)

/** Calls onLine for each line the socket receives. */
const lines = (socket: net.Socket, onLine: (l: string) => void) => {
  let buf = ""
  socket.setEncoding("latin1")
  socket.on("data", (chunk: string) => {
    buf += chunk
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const l = buf.slice(0, i).replace(/\r$/, "")
      buf = buf.slice(i + 1)
      onLine(l)
    }
  })
  socket.on("error", () => {})
}

let stage = "waiting for connection"
const server = net.createServer((raw) => {
  stage = "connected"
  raw.write("220 fake ESMTP\r\n")
  lines(raw, (l) => {
    const verb = l.split(" ")[0]?.toUpperCase()
    if (verb === "EHLO") raw.write("250-fake\r\n250-STARTTLS\r\n250 8BITMIME\r\n")
    else if (verb === "STARTTLS") {
      stage = "STARTTLS requested"
      raw.removeAllListeners("data")
      raw.write("220 go ahead\r\n", () => {
        const secure = new tls.TLSSocket(raw, { isServer: true, cert, key })
        secure.on("error", (e) => console.error("Test server TLS:", e.message))
        let data = false
        lines(secure, (m) => {
          if (data) {
            if (m === ".") {
              data = false
              secure.write("250 queued\r\n")
            }
            return
          }
          const v = m.split(" ")[0]?.toUpperCase()
          stage = "TLS command " + v
          if (v === "EHLO") secure.write("250-fake\r\n250 8BITMIME\r\n")
          else if (v === "MAIL" && mode === "stall") return
          else if (v === "MAIL" || v === "RCPT") secure.write("250 ok\r\n")
          else if (v === "DATA") {
            data = true
            secure.write("354 go\r\n")
          } else if (v === "QUIT") secure.end("221 bye\r\n")
          else secure.write("502 no\r\n")
        })
      })
    } else raw.write("502 no\r\n")
  })
})

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
const port = (server.address() as net.AddressInfo).port // listen on a TCP port: an AddressInfo
smtpTiming.deadlineMs = 1_000
const result = await Effect.runPromise(
  sendEmail(
    {
      host: "127.0.0.1",
      port,
      security: "starttls",
      authentication: { kind: "none", username: "", password: "" },
      from: "from@example.com"
    },
    "to@example.com",
    "Hello",
    "Body"
  ).pipe(
    Effect.match({
      onFailure: (e) => ({ ok: false, error: e._tag, category: "category" in e ? e.category : "" }),
      onSuccess: () => ({ ok: true })
    })
  )
)
// Leave time for a late error on a socket the conversation no longer listens to.
await new Promise((r) => setTimeout(r, 300))
console.error("Last SMTP stage:", stage)
console.log(JSON.stringify(result))
server.close()
process.exit(0)
