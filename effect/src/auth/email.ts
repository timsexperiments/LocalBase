// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Email delivery (internal/auth/email.go, email-delivery.ts): `<root>/email-delivery.json`, and a
 * plain-text message over SMTP the way Go's net/smtp sends one (EHLO, STARTTLS or implicit TLS, AUTH
 * PLAIN, MAIL, RCPT, DATA, QUIT).
 */
import { Data, Effect } from "effect"
import { randomBytes } from "node:crypto"
import * as net from "node:net"
import { join } from "node:path"
import * as tls from "node:tls"
import { marshal } from "../lease/record.ts"
import { AccessLoadError, readConfigFile, removeFile, writePrivate } from "./access.ts"
import { decodeFields, decodeFirst, str } from "./decode.ts"
import { validEmail } from "./policy.ts"
import { byteLen } from "./web.ts"
import { isObject } from "../shared/guards.ts"

/** SMTP authentication. */
export interface EmailAuth {
  /** none | password */
  kind: string
  username: string
  password: string
}

/** email-delivery.json. */
export interface EmailConfig {
  host: string
  port: number
  /** tls | starttls */
  security: string
  authentication: EmailAuth
  from: string
}

/** The TS schema rules: why a configuration is invalid, or undefined. */
export const validateEmail = (c: EmailConfig): string | undefined => {
  const a = c.authentication
  if (c.host === "" || byteLen(c.host) > 253 || c.host.trim() !== c.host || /[ \t\n]/.test(c.host)) {
    return "host is invalid"
  }
  if (c.port < 1 || c.port > 65535) return "port is invalid"
  if (c.security !== "tls" && c.security !== "starttls") return "security must be tls or starttls"
  if (
    a.kind === "password" &&
    (a.username === "" || byteLen(a.username) > 512 || a.password === "" || byteLen(a.password) > 4096)
  ) {
    return "authentication is invalid"
  }
  if (a.kind !== "none" && a.kind !== "password") return "authentication is invalid"
  if (validEmail(c.from) === "" || byteLen(c.from) > 320) return "from is invalid"
  return undefined
}

/** The configuration without credentials, its keys in the order Go writes a map's. */
export const emailSummary = (c: EmailConfig): Record<string, unknown> => ({
  authentication: c.authentication.kind,
  from: c.from,
  host: c.host,
  port: c.port,
  security: c.security
})

/** The configuration as json.Marshal writes the struct. */
export const emailValue = (c: EmailConfig): unknown => {
  const authentication: Record<string, unknown> = { kind: c.authentication.kind }
  if (c.authentication.username !== "") authentication["username"] = c.authentication.username
  if (c.authentication.password !== "") authentication["password"] = c.authentication.password
  return { host: c.host, port: c.port, security: c.security, authentication, from: c.from }
}

export const emailJSON = (c: EmailConfig): string => marshal(emailValue(c))

/** Parses email-delivery.json's text; undefined where Go's decoder fails. */
export const parseEmail = (text: string): EmailConfig | undefined => {
  try {
    const v: unknown = decodeFirst(text)
    if (!isObject(v) && v !== null) return undefined
    return decodeEmail(v)
  } catch {
    return undefined
  }
}

/** Reads a parsed configuration as Go decodes the struct (unknown fields refused); throws DecodeError where Go fails. */
export const decodeEmail = (v: unknown): EmailConfig => {
  const f = decodeFields(v, {
    host: "string",
    port: "int",
    security: "string",
    authentication: "any",
    from: "string"
  })
  const a = decodeFields(f["authentication"] ?? null, { kind: "string", username: "string", password: "string" })
  return {
    host: str(f, "host"),
    port: typeof f["port"] === "number" ? f["port"] : 0,
    security: str(f, "security"),
    authentication: { kind: str(a, "kind"), username: str(a, "username"), password: str(a, "password") },
    from: str(f, "from")
  }
}

export const emailPath = (rootDir: string): string => join(rootDir, "email-delivery.json")

/** A configuration Validate refused. */
export class InvalidEmailError extends Data.TaggedError("InvalidEmailError")<{ readonly message: string }> {}

/** Reads email-delivery.json; undefined when not configured. */
export const loadEmail = Effect.fn("auth.loadEmail")(function* (rootDir: string) {
  const text = yield* readConfigFile(emailPath(rootDir), "Unable to read email delivery configuration.")
  if (text === undefined) return undefined
  const c = parseEmail(text)
  if (c === undefined || validateEmail(c) !== undefined) {
    return yield* new AccessLoadError({
      message: "Invalid email-delivery.json. Configure email delivery again with the LocalBase CLI."
    })
  }
  return c
})

/** Writes email-delivery.json (0600). */
export const saveEmail = Effect.fn("auth.saveEmail")(function* (rootDir: string, c: EmailConfig) {
  const invalid = validateEmail(c)
  if (invalid !== undefined) return yield* new InvalidEmailError({ message: invalid })
  yield* writePrivate(emailPath(rootDir), emailValue(c))
})

/** Removes email-delivery.json; false if it was absent. */
export const disableEmail = (rootDir: string) => removeFile(emailPath(rootDir))

/** Why delivery failed, without the server's text. */
export class DeliveryError extends Data.TaggedError("DeliveryError")<{
  readonly category: string
  readonly message: string
}> {
  constructor(category: string) {
    super({ category, message: `Email delivery failed (${category}).` })
  }
}

/** A message refused before anything was sent. */
export class InvalidMessageError extends Data.TaggedError("InvalidMessageError")<{ readonly message: string }> {
  constructor() {
    super({ message: "invalid email" })
  }
}

/** A server's answer that wasn't the one expected, as Go's textproto.Error prints it: "550 text". */
class SmtpReply extends Error {}

/** Go's categorize, for the errors Node and the server give. */
export const categorize = (err: unknown): DeliveryError => {
  if (err instanceof DeliveryError) return err
  const code = typeof err === "object" && err !== null && "code" in err ? String(err.code) : ""
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EAI_NONAME") return new DeliveryError("dns")
  if (code === "ETIMEDOUT" || msg.includes("timed out") || msg.includes("timeout")) return new DeliveryError("timeout")
  if (
    code.startsWith("ERR_TLS") ||
    code.startsWith("ERR_SSL") ||
    code.includes("CERT") ||
    msg.includes("tls") ||
    msg.includes("certificate")
  ) {
    return new DeliveryError("tls")
  }
  if (msg.startsWith("535") || msg.startsWith("534") || msg.includes("auth")) return new DeliveryError("authentication")
  if (msg.startsWith("55") || msg.startsWith("50")) return new DeliveryError("recipient")
  if (
    msg.includes("connect") ||
    msg.includes("refused") ||
    msg.includes("reset") ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET"
  ) {
    return new DeliveryError("connect")
  }
  return new DeliveryError("unknown")
}

// --- encodings ----------------------------------------------------------------------------

const HEX = "0123456789ABCDEF"

/** mime/quotedprintable's Writer in text mode, over the whole text. */
export const quotedPrintable = (text: string): string => {
  const out: Array<string> = []
  let line = ""
  let cr = false
  const flush = () => {
    out.push(line)
    line = ""
  }
  const crlf = () => {
    line += "\r\n"
    flush()
  }
  const soft = () => {
    line += "="
    crlf()
  }
  const encode = (b: number) => {
    if (76 - 1 - line.length < 3) soft()
    line += "=" + HEX[b >> 4] + HEX[b & 0x0f]
  }
  const checkLast = () => {
    if (line.length === 0) return
    const last = line.charCodeAt(line.length - 1)
    if (last === 0x20 || last === 0x09) {
      line = line.slice(0, -1)
      encode(last)
    }
  }
  for (const b of new TextEncoder().encode(text)) {
    const plain = (b >= 0x21 && b <= 0x7e && b !== 0x3d) || b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d
    if (!plain) {
      encode(b)
      continue
    }
    if (b === 0x0a || b === 0x0d) {
      if (cr && b === 0x0a) {
        cr = false
        continue
      }
      if (b === 0x0d) cr = true
      checkLast()
      crlf()
      continue
    }
    if (line.length === 76 - 1) soft()
    line += String.fromCharCode(b)
    cr = false
  }
  checkLast()
  flush()
  return out.join("")
}

/** mime.QEncoding.Encode("utf-8", s). */
export const qEncode = (s: string): string => {
  if (!/[^\x20-\x7e\t]/.test(s)) return s
  const max = 75 - "=?utf-8?q?".length - "?=".length
  const words: Array<string> = []
  let word = ""
  for (const ch of s) {
    let enc = ""
    for (const b of new TextEncoder().encode(ch)) {
      if (b === 0x20) enc += "_"
      else if (b >= 0x20 && b <= 0x7e && b !== 0x3d && b !== 0x3f && b !== 0x5f) enc += String.fromCharCode(b)
      else enc += "=" + HEX[b >> 4] + HEX[b & 0x0f]
    }
    if (word.length + enc.length > max) {
      words.push(word)
      word = ""
    }
    word += enc
  }
  words.push(word)
  return words.map((w) => `=?utf-8?q?${w}?=`).join(" ")
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** time.Now().Format(time.RFC1123Z), in local time. */
export const rfc1123z = (d: Date = new Date()): string => {
  const p = (n: number) => String(n).padStart(2, "0")
  const off = -d.getTimezoneOffset()
  const sign = off < 0 ? "-" : "+"
  const a = Math.abs(off)
  return `${DAYS[d.getDay()]}, ${p(d.getDate())} ${MONTHS[d.getMonth()]} ${d.getFullYear()} ${p(d.getHours())}:${p(
    d.getMinutes()
  )}:${p(d.getSeconds())} ${sign}${p(Math.floor(a / 60))}${p(a % 60)}`
}

// --- SMTP ---------------------------------------------------------------------------------

/** Reads SMTP replies from a socket, and writes commands to it. */
class Conversation {
  private buffer = ""
  private waiting: ((line: string | Error) => void) | undefined
  private lines: Array<string> = []
  private failure: Error | undefined

  constructor(public socket: net.Socket) {
    this.attach(socket)
  }

  attach(socket: net.Socket): void {
    this.socket = socket
    this.buffer = ""
    socket.setEncoding("latin1")
    socket.on("data", (chunk: string) => {
      this.buffer += chunk
      for (let i = this.buffer.indexOf("\n"); i >= 0; i = this.buffer.indexOf("\n")) {
        this.push(this.buffer.slice(0, i).replace(/\r$/, ""))
        this.buffer = this.buffer.slice(i + 1)
      }
    })
    socket.on("error", (e) => this.fail(e))
    socket.on("close", () => this.fail(new Error("connection reset")))
  }

  detach(): void {
    this.socket.removeAllListeners("data")
    this.socket.removeAllListeners("error")
    this.socket.removeAllListeners("close")
  }

  private push(line: string): void {
    const w = this.waiting
    if (w !== undefined) {
      this.waiting = undefined
      w(line)
    } else {
      this.lines.push(line)
    }
  }

  private fail(e: Error): void {
    this.failure ??= e
    const w = this.waiting
    if (w !== undefined) {
      this.waiting = undefined
      w(e)
    }
  }

  private line(): Promise<string> {
    const l = this.lines.shift()
    if (l !== undefined) return Promise.resolve(l)
    if (this.failure !== undefined) return Promise.reject(this.failure)
    return new Promise((resolve, reject) => {
      this.waiting = (v) => (v instanceof Error ? reject(v) : resolve(v))
    })
  }

  /** A whole reply: its code, and its lines' text. */
  async reply(): Promise<{ readonly code: number; readonly lines: Array<string> }> {
    const lines: Array<string> = []
    for (;;) {
      const l = await this.line()
      const m = /^(\d{3})([ -]?)(.*)$/.exec(l)
      if (m === null) throw new Error("short response: " + l)
      lines.push(m[3] ?? "")
      if (m[2] !== "-") return { code: Number(m[1]), lines }
    }
  }

  /** Sends a command and expects a reply whose code starts with want's digits. */
  async cmd(command: string | undefined, want: number): Promise<Array<string>> {
    if (command !== undefined) this.socket.write(command + "\r\n", "latin1")
    const r = await this.reply()
    const ok =
      want < 10 ? Math.floor(r.code / 100) === want : want < 100 ? Math.floor(r.code / 10) === want : r.code === want
    if (!ok) throw new SmtpReply(`${r.code} ${r.lines.join("\n")}`)
    return r.lines
  }
}

/**
 * The TLS options for host: Go's tls.Config{ServerName: c.Host}. Bun refuses an IP address as
 * servername, so an IP host goes as host only; the certificate is then checked against its IP SANs,
 * as Go does.
 */
const tlsTarget = (host: string): { host: string; servername?: string } =>
  net.isIP(host) === 0 ? { host, servername: host } : { host }

const connect = (c: EmailConfig): Promise<net.Socket> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy()
      reject(Object.assign(new Error("dial timeout"), { code: "ETIMEDOUT" }))
    }, 10_000)
    const done = () => {
      clearTimeout(timer)
      socket.removeListener("error", failed)
      resolve(socket)
    }
    const failed = (e: Error) => {
      clearTimeout(timer)
      reject(e)
    }
    const socket: net.Socket =
      c.security === "tls"
        ? tls.connect({ ...tlsTarget(c.host), port: c.port, minVersion: "TLSv1.2" }, done)
        : net.connect({ host: c.host, port: c.port }, done)
    socket.once("error", failed)
  })

const startTLS = (socket: net.Socket, host: string): Promise<tls.TLSSocket> =>
  new Promise((resolve, reject) => {
    const secure = tls.connect({ socket, ...tlsTarget(host), minVersion: "TLSv1.2" }, () => {
      secure.removeListener("error", reject)
      resolve(secure)
    })
    secure.once("error", reject)
  })

/** How long a whole SMTP session may take once connected (Go's conn.SetDeadline); tests shorten it. */
export const smtpTiming = { deadlineMs: 30_000 }

const send = async (c: EmailConfig, to: string, data: string): Promise<void> => {
  let socket: net.Socket
  try {
    socket = await connect(c)
  } catch (e) {
    throw categorize(e)
  }
  const talk = new Conversation(socket)
  // Without it, a server that stops answering holds the sign-in that's waiting for this. Like Go's
  // conn.SetDeadline it fails the conversation's next read; it destroys the socket the conversation
  // is on now (the TLS one after STARTTLS), whose 'error' listener turns it into a timeout.
  const deadline = setTimeout(
    () => talk.socket.destroy(Object.assign(new Error("i/o timeout"), { code: "ETIMEDOUT" })),
    smtpTiming.deadlineMs
  )
  try {
    try {
      await talk.cmd(undefined, 220)
    } catch (e) {
      throw categorize(e)
    }
    let ext: Array<string>
    try {
      ext = await talk.cmd("EHLO localhost", 250)
    } catch {
      ext = []
      await talk.cmd("HELO localhost", 250).catch((e: unknown) => Promise.reject(categorize(e)))
    }
    const has = (name: string) => ext.slice(1).some((l) => l.toUpperCase().split(" ")[0] === name)
    if (c.security === "starttls") {
      if (!has("STARTTLS")) throw new DeliveryError("tls")
      try {
        await talk.cmd("STARTTLS", 220)
        talk.detach()
        // The raw socket stays under the TLS one; an error on it must not go unhandled.
        talk.socket.on("error", () => {})
        talk.attach(await startTLS(talk.socket, c.host))
        ext = await talk.cmd("EHLO localhost", 250)
      } catch {
        throw new DeliveryError("tls")
      }
    }
    if (c.authentication.kind === "password") {
      const plain = Buffer.from(`\0${c.authentication.username}\0${c.authentication.password}`).toString("base64")
      try {
        await talk.cmd("AUTH PLAIN " + plain, 235)
      } catch {
        throw new DeliveryError("authentication")
      }
    }
    let mail = `MAIL FROM:<${c.from}>`
    if (has("8BITMIME")) mail += " BODY=8BITMIME"
    if (has("SMTPUTF8")) mail += " SMTPUTF8"
    try {
      await talk.cmd(mail, 25)
    } catch (e) {
      throw categorize(e)
    }
    try {
      await talk.cmd(`RCPT TO:<${to}>`, 25)
    } catch {
      throw new DeliveryError("recipient")
    }
    try {
      await talk.cmd("DATA", 354)
      const stuffed = data.replace(/(^|\r\n)\./g, "$1..")
      talk.socket.write(stuffed + (stuffed.endsWith("\r\n") ? "" : "\r\n") + ".\r\n", "latin1")
      await talk.cmd(undefined, 250)
      await talk.cmd("QUIT", 221)
    } catch (e) {
      throw categorize(e)
    }
  } finally {
    clearTimeout(deadline)
    talk.detach()
    talk.socket.on("error", () => {})
    talk.socket.destroy()
  }
}

/** base64url of n random bytes, without padding. */
const randomToken = (n: number): string => randomBytes(n).toString("base64url")

/** Delivers a plain-text message. */
export const sendEmail = (
  c: EmailConfig,
  to: string,
  subject: string,
  text: string
): Effect.Effect<void, DeliveryError | InvalidMessageError> => {
  if (validEmail(to) === "" || subject === "" || byteLen(subject) > 200 || text === "" || byteLen(text) > 100_000) {
    return Effect.fail(new InvalidMessageError())
  }
  const body = quotedPrintable(text.replaceAll("\n", "\r\n"))
  const message =
    `From: ${c.from}\r\nTo: ${to}\r\nSubject: ${qEncode(subject)}\r\nDate: ${rfc1123z()}\r\n` +
    `Message-ID: <${randomToken(16)}@${c.host}>\r\nMIME-Version: 1.0\r\n` +
    `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${body}`
  // The message goes over the wire as UTF-8 bytes; the socket writes latin1 strings byte for byte.
  const wire = Buffer.from(message, "utf8").toString("latin1")
  return Effect.tryPromise({ try: () => send(c, to, wire), catch: categorize }).pipe(Effect.withSpan("auth.sendEmail"))
}
