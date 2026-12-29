// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The password of a backup: typed at a terminal, which doesn't show it, or read from a file. It is never an
 * argument or an environment variable, which other programs can read.
 */
import { Effect, Redacted } from "effect"
import { closeSync, fstatSync, openSync, readSync } from "node:fs"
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

/** One line typed at a terminal that doesn't show it. Ctrl-C ends the command as it does anywhere else. */
const hidden = (c: Ctx, question: string): Effect.Effect<string, unknown> =>
  Effect.callback((resume) => {
    const { stdin } = process
    const decoder = new StringDecoder("utf8")
    let text = ""
    const stop = () => {
      stdin.off("data", onData)
      stdin.off("end", onEnd)
      stdin.setRawMode(false)
      stdin.pause()
      c.stderr.write("\n")
    }
    const onEnd = () => {
      stop()
      resume(Effect.fail(commandError("Stopped. Nothing was changed.")))
    }
    const onData = (chunk: Buffer | string) => {
      // An arrow or another key that sends a sequence isn't part of a password.
      // eslint-disable-next-line no-control-regex
      const typed = decoder.write(Buffer.from(chunk)).replace(/\x1b(?:\[[0-9;?]*[ -/]*[@-~]|O.|)/g, "")
      for (const key of typed) {
        if (key === "\r" || key === "\n") {
          stop()
          return resume(Effect.succeed(text))
        }
        // The interruption stops the reading, as it does every other step.
        if (key === "\x03") return void process.kill(process.pid, "SIGINT")
        if (key === "\x04") return onEnd()
        if (key === "\x7f" || key === "\b") text = [...text].slice(0, -1).join("")
        else if (key === "\x15") text = ""
        else if (key >= " ") text += key
      }
    }
    c.stderr.write(question)
    stdin.setRawMode(true)
    stdin.on("data", onData)
    stdin.on("end", onEnd)
    stdin.resume()
    return Effect.sync(stop)
  })

const TRIES = 3

/** Asks for a new backup's password. Blank is undefined: no password. */
export const askNewPassword = (c: Ctx): Effect.Effect<Password | undefined, unknown> =>
  Effect.gen(function* () {
    c.error`Give this backup a password to encrypt it, with your secrets in it. Leave it blank for a backup without your secrets.`
    c.error`If you forget the password, nobody can open the backup, and there is no way to recover it.`
    for (let n = 0; n < TRIES; n++) {
      const first = yield* hidden(c, "Password (blank for none): ")
      if (first === "") return undefined
      const problem = passwordProblem(first)
      if (problem !== "") {
        c.error`${problem}`
        continue
      }
      if ((yield* hidden(c, "The same password again: ")) === first) return Redacted.make(first)
      c.error`The two passwords weren't the same. Nothing was written yet.`
    }
    return yield* commandError("Stopped. Nothing was written.")
  })

/** Where a restore gets the password of an encrypted backup. */
export const passwordSource = (c: Ctx): Effect.Effect<PasswordSource, unknown> =>
  Effect.map(givenPassword(c), (given) => ({
    expected: given !== undefined,
    tries: given === undefined && canAsk(c) ? TRIES : 1,
    ask: (again) =>
      Effect.gen(function* () {
        if (given !== undefined || !canAsk(c)) return given
        if (again) c.error`That isn't the password of this backup. Try again.`
        return Redacted.make(yield* hidden(c, "This backup is encrypted. Its password: "))
      })
  }))
