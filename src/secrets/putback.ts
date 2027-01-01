// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The commands that put back the secrets a backup left out. */
import { validIssuer, validOrigin } from "../auth/urls.ts"
import { Schema, type Types } from "effect"
import { sparseText, sparseTexts, text } from "../shared/schema.ts"
import type { SecretColumn } from "../store/secrets.ts"

/**
 * Names a secret a backup leaves out, and how to put it back. It never holds a
 * value. A restore builds its command from the fields, checked, and never prints restore, which a file
 * can say anything in.
 */
export const RemovedSecretSchema = Schema.Struct({
  name: text,
  restore: text,
  kind: sparseText,
  id: sparseText,
  /** A sign-in provider's name, for --name. */
  label: sparseText,
  issuer: sparseText,
  clientId: sparseText,
  /** Where a download credential is sent, or the address people sign in at. */
  origins: sparseTexts,
  /** Names only. */
  headers: sparseTexts
})
export type RemovedSecret = Types.Mutable<typeof RemovedSecretSchema.Type>

const nothingRemoved = Schema.decodeSync(RemovedSecretSchema)({})

export const removedSecret = (r: Partial<RemovedSecret>): RemovedSecret => ({ ...nothingRemoved, ...r })

// Kinds of secret a backup can leave out, as a file records them.
export const KIND_HF_TOKEN = "hf-token"
export const KIND_OTLP_HEADERS = "otel-headers"
export const KIND_OIDC = "oidc"
export const KIND_SMTP = "smtp"
export const KIND_DOWNLOAD = "download"
export const KIND_TOOL = "tool-server"
export const KIND_SEARCH = "web-search"

// The same rules as the commands that take these back: auth's registration ids and acquire's profile ids
// and header names.
const REGISTRATION_ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const PROFILE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
const TOOL_SERVER_ID = /^[0-9a-f-]{36}$/
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/
/** Needs no quoting in a POSIX shell. */
const SHELL_PLAIN = /^[A-Za-z0-9._:/@%+=,-]+$/

/** What a removed secret is called, made here from its kind and id, not taken from a file. */
export const secretName = (r: Pick<RemovedSecret, "kind" | "id" | "name">): string => {
  switch (r.kind) {
    case KIND_HF_TOKEN:
      return "Hugging Face token"
    case KIND_OTLP_HEADERS:
      return "OTLP headers"
    case KIND_OIDC:
      return "OIDC client secret (" + r.id + ")"
    case KIND_SMTP:
      return "SMTP password"
    case KIND_DOWNLOAD:
      return "download credential (" + r.id + ")"
    case KIND_TOOL:
      return "tool server secret (" + r.id + ")"
    case KIND_SEARCH:
      return "search service key"
  }
  return r.name
}

/**
 * Printable ASCII with no control characters, at most max bytes: what a command can carry
 * once quoted, and what reads the same on any terminal.
 */
export const plainText = (s: string, max: number): boolean => {
  if (Buffer.byteLength(s) > max) return false
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0
    if (c < 0x20 || c > 0x7e) return false
  }
  return true
}

/** Quotes a value for a POSIX shell, when it needs it. */
export const shellArg = (s: string): string => (SHELL_PLAIN.test(s) ? s : "'" + s.replaceAll("'", `'\\''`) + "'")

/**
 * Gives --name=value, with the value quoted for a POSIX shell. Joined with =, a value that starts
 * with - can't be taken for an option, and the word starts with --, so zsh doesn't expand a value that
 * starts with =. The CLI splits at the first =.
 */
export const option = (name: string, value: string): string => "--" + name + "=" + shellArg(value)

/**
 * The command that puts a removed secret back, built from its fields. With check, every field from the
 * file has to pass the rule of the command it goes into: a backup is input from someone else, so nothing
 * it says is printed as a command. Without, it's this root's own data, for the backup's own output.
 */
export const putBackCommand = (
  r: RemovedSecret,
  check: boolean
): { readonly command: string; readonly ok: boolean } => {
  const ok = (valid: boolean) => valid || !check
  const no = { command: "", ok: false }
  switch (r.kind) {
    case KIND_HF_TOKEN:
      return { command: "local-base configure --hf-token <token>", ok: true }
    case KIND_OTLP_HEADERS:
      return { command: "local-base configure --otel-headers <key=value,...>", ok: true }
    case KIND_SEARCH:
      return { command: "local-base web-search set --key-env <ENVIRONMENT_VARIABLE>", ok: true }
    case KIND_SMTP:
      return {
        command:
          "local-base access email configure --host <smtp.example.com> --port <587> --security <tls|starttls> --username <username> --password-env <ENVIRONMENT_VARIABLE> --from <localbase@example.com>",
        ok: true
      }
    case KIND_OIDC:
      if (
        !ok(
          REGISTRATION_ID.test(r.id) &&
            plainText(r.label, 100) &&
            validIssuer(r.issuer) &&
            plainText(r.clientId, 256) &&
            r.clientId !== "" &&
            !/[ \t]/.test(r.clientId) &&
            r.origins.every(validOrigin)
        )
      ) {
        return no
      }
      return {
        command: `local-base access oidc add ${option("id", r.id)} ${option("name", r.label)} ${option("issuer", r.issuer)} ${option("client-id", r.clientId)} --client-secret-env <ENVIRONMENT_VARIABLE> ${r.origins[0] === undefined ? "--origin <https://localbase.example.com>" : option("origin", r.origins[0])}`,
        ok: true
      }
    case KIND_TOOL:
      if (!ok(TOOL_SERVER_ID.test(r.id))) return no
      // Its owner's to put back, and only they can.
      return { command: "its owner edits the tool server under Tools in the web interface", ok: true }
    case KIND_DOWNLOAD: {
      if (!ok(PROFILE_ID.test(r.id))) return no
      const parts = ["local-base auth-profiles add " + option("id", r.id)]
      for (const o of r.origins) {
        if (!ok(validOrigin(o))) return no
        parts.push(option("origin", o))
      }
      for (const h of r.headers) {
        if (!ok(HEADER_NAME.test(h))) return no
        parts.push(option("header-env", h) + "=<ENVIRONMENT_VARIABLE>")
      }
      return { command: parts.join(" "), ok: true }
    }
  }
  return no
}

/** The same command for the root at dir, since without --root it would change the default one. */
export const forRoot = (command: string, dir: string): string =>
  command.replace(/^local-base /, () => `local-base --root ${shellArg(dir)} `)

/**
 * A secret a file says was left out, and the command this version built for it, if it could
 * check every part.
 */
export interface PutBack {
  readonly name: string
  readonly command: string
}

/** Keeps at most max runes of s. */
export const bounded = (s: string, max: number): string => {
  const runes = [...s]
  return runes.length <= max ? s : runes.slice(0, max).join("") + "..."
}

/**
 * What a restore says about one removed secret. A name this version can make is its own, and otherwise
 * the file's, kept short.
 */
export const putBack = (r: RemovedSecret): PutBack => {
  const { command, ok } = putBackCommand(r, true)
  if (!ok) return { name: bounded(r.name, 120), command: "" }
  return { name: secretName(r), command }
}

const KINDS = { hf_token: KIND_HF_TOKEN, otel_headers: KIND_OTLP_HEADERS, secret: KIND_TOOL, value: KIND_SEARCH }

/** What says which secret a column holds, and how to put it back. */
export const columnSecret = (s: SecretColumn): RemovedSecret =>
  removedSecret({ kind: KINDS[s.column], id: s.table === "tool_servers" ? s.id : "" })
