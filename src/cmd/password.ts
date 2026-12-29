// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The password of a backup: typed at a terminal, which doesn't show it, or read from a file. It is never an
 * argument or an environment variable, which other programs can read.
 */
import { Effect, Redacted, Scope } from "effect"
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs"
import { StringDecoder } from "node:string_decoder"
import { type Password, passwordProblem, type PasswordSource } from "../backup/encryption.ts"
import { type Ctx, inputf, type Option } from "../cli/cli.ts"
import { isNotExist } from "../safefile/safefile.ts"
import { commandError, onFile } from "./errors.ts"

export const passwordFileOption: Option = {
  name: "password-file",
  value: "<path|->",
  help: "A file that holds only the backup's password, or - for stdin"
}

/** Whether a person can be asked, and will see the question. */
export const canAsk = (c: Ctx): boolean =>
  !c.global.json && !c.global.nonInteractive && process.stdin.isTTY === true && process.stderr.isTTY === true

const MAX_FILE_BYTES = 16 << 10

/** The one line a file, a pipe or stdin holds. */
const readFrom = (path: string) =>
  Effect.gen(function* () {
    const named = path === "-" ? "stdin" : path
    const { bytes, shared } = yield* onFile(named, () => {
      const fd = path === "-" ? 0 : openSync(path, "r")
      try {
        const info = fstatSync(fd)
        const buf = Buffer.alloc(MAX_FILE_BYTES)
        let n = 0
        for (let got = 1; got > 0 && n < buf.length; n += got) got = readSync(fd, buf, n, buf.length - n, null)
        // A mounted secret is often root's own, and readable by everyone in its container.
        const shared = info.isFile() && info.uid === process.getuid?.() && (info.mode & 0o044) !== 0
        return { bytes: buf.subarray(0, n), shared }
      } finally {
        if (path !== "-") closeSync(fd)
      }
    }).pipe(
      Effect.mapError((e) =>
        commandError(`The password can't be read: ${isNotExist(e) ? "there is no file at " + named : e.message}`)
      )
    )
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r?\n$/, ""),
      catch: () => inputf(`The password in ${named} isn't text in UTF-8.`)
    })
    // Never a backup without its secrets because a script's file came out empty.
    if (text === "") return yield* inputf(`There is no password in ${named}.`)
    if (/[\r\n]/.test(text)) return yield* inputf(`${named} has more than one line. It must hold only the password.`)
    return { password: Redacted.make(text), shared }
  })

/** The password --password-file gives, or undefined without that option. */
export const givenPassword = (c: Ctx) =>
  Effect.gen(function* () {
    if (!c.has("password-file")) return undefined
    const path = c.string("password-file")
    if (path === "") return yield* inputf("--password-file needs a file, or - for stdin.")
    const { password, shared } = yield* readFrom(path)
    if (shared) c.error`Other users can read ${path}, and with it this backup.`
    return password
  })

/** Reads what waits at the terminal, and drops it. Whether there was any. */
const drop = (): boolean => {
  if (process.platform === "win32") return false
  let fd: number | undefined
  let any = false
  try {
    fd = openSync("/dev/tty", constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY)
    const buf = Buffer.alloc(4096)
    while (readSync(fd, buf, 0, buf.length, null) > 0) any = true
    buf.fill(0)
  } catch {
    // Nothing waits any more, or this terminal can't be opened by that name.
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  return any
}

interface Hidden {
  /** One line that the terminal doesn't show. */
  readonly ask: (question: string) => Effect.Effect<string, unknown>
  /** Forgets what was typed ahead of the next question. */
  readonly forget: () => void
}

/**
 * A terminal that shows nothing that is typed until the scope closes. It stays so between questions, when someone may
 * be typing already. Ctrl-C ends the command as it does anywhere else.
 */
const hidden = (c: Ctx): Effect.Effect<Hidden, never, Scope.Scope> =>
  Effect.map(
    Effect.acquireRelease(
      Effect.sync(() => {
        const { stdin } = process
        const decoder = new StringDecoder("utf8")
        let typed = ""
        let last = ""
        let ended = false
        let look = () => {}
        const onEnd = () => {
          ended = true
          look()
        }
        const onData = (chunk: Buffer | string) => {
          // An arrow or another key that sends a sequence isn't part of a password.
          // eslint-disable-next-line no-control-regex
          const keys = decoder.write(Buffer.from(chunk)).replace(/\x1b(?:\[[0-9;?]*[ -/]*[@-~]|O.|)/g, "")
          for (const key of keys) {
            // The interruption stops the reading, as it does every other step.
            if (key === "\x03") return void process.kill(process.pid, "SIGINT")
            // The end of a pasted line can be two characters.
            if (key !== "\n" || last !== "\r") typed += key
            last = key
          }
          look()
        }
        stdin.setRawMode(true)
        if (drop()) c.error`What you typed before the question isn't used, and may show above.`
        stdin.on("data", onData)
        stdin.on("end", onEnd)
        stdin.resume()

        /** The line typed so far, once it is finished. undefined is the end of all typing. */
        const line = (): { readonly text: string | undefined } | undefined => {
          let text = ""
          for (const [at, key] of [...typed].entries()) {
            if (key === "\r" || key === "\n") {
              typed = [...typed].slice(at + 1).join("")
              return { text }
            }
            if (key === "\x04") return { text: undefined }
            if (key === "\x7f" || key === "\b") text = [...text].slice(0, -1).join("")
            else if (key === "\x15") text = ""
            else if (key >= " " || key === "\t") text += key
          }
          return ended ? { text: undefined } : undefined
        }
        return {
          ask: (question: string) =>
            Effect.callback<string, unknown>((resume) => {
              c.stderr.write(question)
              look = () => {
                const got = line()
                if (got === undefined) return
                look = () => {}
                c.stderr.write("\n")
                resume(
                  got.text === undefined
                    ? Effect.fail(commandError("Stopped. Nothing was changed."))
                    : Effect.succeed(got.text)
                )
              }
              look()
              return Effect.sync(() => {
                look = () => {}
                c.stderr.write("\n")
              })
            }),
          forget: () => {
            drop()
            typed = ""
          },
          close: () => {
            stdin.off("data", onData)
            stdin.off("end", onEnd)
            // Some systems show what still waits when they show typing again.
            drop()
            stdin.setRawMode(false)
            stdin.pause()
          }
        }
      }),
      (t) => Effect.sync(t.close)
    ),
    ({ ask, forget }) => ({ ask, forget })
  )

const TRIES = 3

/** Asks for a new backup's password. Blank is undefined: no password. */
export const askNewPassword = (c: Ctx): Effect.Effect<Password | undefined, unknown> =>
  Effect.gen(function* () {
    const terminal = yield* hidden(c)
    c.error`Give this backup a password to encrypt it, with your secrets in it. Leave it blank for a backup without your secrets.`
    c.error`If you forget the password, nobody can open the backup, and there is no way to recover it.`
    for (let n = 0; n < TRIES; n++) {
      // A second Enter for the last question must not count as "no password" for this one.
      if (n > 0) terminal.forget()
      const first = yield* terminal.ask("Password (blank for none): ")
      if (first === "") return undefined
      const problem = passwordProblem(first)
      if (problem !== "") {
        c.error`${problem}`
        continue
      }
      if ((yield* terminal.ask("The same password again: ")) === first) return Redacted.make(first)
      c.error`The two passwords weren't the same. Nothing was written yet.`
    }
    return yield* commandError("Stopped. Nothing was written.")
  }).pipe(Effect.scoped)

/** Where a restore gets the password of an encrypted backup. Once it asked, typing stays hidden until the scope closes. */
export const passwordSource = Effect.fnUntraced(function* (c: Ctx) {
  const given = yield* givenPassword(c)
  const scope = yield* Effect.scope
  let terminal: Hidden | undefined
  const source: PasswordSource = {
    expected: given !== undefined,
    tries: given === undefined && canAsk(c) ? TRIES : 1,
    ask: (again) =>
      Effect.gen(function* () {
        if (given !== undefined || !canAsk(c)) return given
        if (again) c.error`That isn't the password of this backup. Try again.`
        terminal ??= yield* Scope.provide(hidden(c), scope)
        return Redacted.make(yield* terminal.ask("This backup is encrypted. Its password: "))
      })
  }
  return source
})
