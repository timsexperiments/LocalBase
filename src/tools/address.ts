// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Where a tool server is, and what may be sent to it. */
import * as netguard from "../netguard/netguard.ts"
import { HEADER_NAME } from "./definition.ts"

const MAX_ADDRESS = 2000

/** A tool server as a request to it needs it. */
export interface Target {
  readonly id: string
  readonly address: string
  /** Whether it may be on this computer's own network. A public one never is, whatever its name leads to. */
  readonly ownNetwork: boolean
  /** The header the secret goes in, or "" for a bearer token. */
  readonly header: string
  readonly secret: string
}

export const ADDRESS_HELP =
  "Give the address of a tool server, such as https://tools.example/mcp, without a name or password in it."

/** An address as it is kept, or undefined when it isn't one of a tool server. */
export const toolAddress = (given: string): string | undefined => {
  let u: URL
  try {
    u = new URL(given.trim())
  } catch {
    return undefined
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username !== "" || u.password !== "") return undefined
  u.hash = ""
  return u.href.length <= MAX_ADDRESS ? u.href : undefined
}

/** Whether an address says by itself that it is on this computer or its network. */
export const namesOwnNetwork = (address: string): boolean =>
  netguard.checkUrl({}, address)?.class === netguard.Private

/** What HTTP or the protocol itself says in a request, and a person's header must not. */
const TAKEN = new Set([
  ...["accept", "accept-encoding", "connection", "content-encoding", "content-length", "content-type", "expect"],
  ...["host", "keep-alive", "origin", "proxy-authorization", "proxy-connection", "te", "trailer"],
  ...["transfer-encoding", "upgrade", "user-agent"]
])

export const validHeader = (name: string): boolean =>
  HEADER_NAME.test(name) && !TAKEN.has(name.toLowerCase()) && !/^mcp-/i.test(name)

/** What a header can carry: visible ASCII, with spaces inside it. */
export const validSecret = (secret: string): boolean =>
  secret.length <= 4096 && /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(secret)
