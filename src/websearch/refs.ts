// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What stands for a search result when its page is asked for. Only an address the gateway handed out
 * as a result, to the same person and lately, can be read: a model, or whoever writes to it, can't
 * have an address of its own opened. The gateway keeps nothing of what was found.
 */
import { createHmac, randomBytes } from "node:crypto"
import { constantTimeEqual } from "../auth/auth.ts"

export const REF_LIFE_MS = 60 * 60 * 1000

export class Refs {
  /** New with each start, so older references end with the gateway that made them. */
  private readonly key = randomBytes(32)
  constructor(private readonly now: () => number = Date.now) {}

  private sign(owner: string, body: string): string {
    return createHmac("sha256", this.key)
      .update(JSON.stringify([owner, body]))
      .digest("base64url")
  }

  make(owner: string, url: string): string {
    const body = Buffer.from(JSON.stringify([this.now() + REF_LIFE_MS, url])).toString("base64url")
    return `${body}.${this.sign(owner, body)}`
  }

  /** The address a reference stands for, or undefined when it isn't one of this person's, or is too old. */
  open(owner: string, ref: string): string | undefined {
    const [body = "", signature = "", ...more] = ref.split(".")
    if (more.length > 0 || !constantTimeEqual(signature, this.sign(owner, body))) return undefined
    const [until, url] = JSON.parse(Buffer.from(body, "base64url").toString()) as [number, string]
    return this.now() <= until ? url : undefined
  }
}
