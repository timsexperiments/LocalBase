// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `secrets`: whether the stored secrets are encrypted and can be opened, and giving up those that can't. */
import { Effect } from "effect"
import { type Ctx, inputf } from "../cli/cli.ts"
import { withOperation } from "../lease/lease.ts"
import {
  checkLost,
  forgetLost,
  secretsJson,
  secretsNotices,
  type SecretsStatus,
  secretsStatus
} from "../secrets/status.ts"
import { type Cmd, withEnv } from "./common.ts"
import { type Env, storeOf } from "./env.ts"
import { refreshGateway } from "./gateway.ts"

const sayHowToRestore = (c: Ctx, s: SecretsStatus) => {
  if (s.unreadable.length === 0) return
  c.info`To enter them again:`
  for (const u of s.unreadable) c.info`  ${u.name}: ${u.restore}`
}

const status = (c: Ctx, e: Env) =>
  Effect.gen(function* () {
    const s = yield* secretsStatus(e.root.dir, storeOf(e))
    if (s.encrypted + s.asText.length + s.unread.length === 0) c.info`This root holds no secrets.`
    else c.info`Encrypted secrets: ${s.encrypted}.`
    for (const line of secretsNotices(s)) c.info`${line}`
    sayHowToRestore(c, s)
    return secretsJson(s)
  })

const forget = (c: Ctx, e: Env) =>
  Effect.gen(function* () {
    const before = yield* secretsStatus(e.root.dir, storeOf(e))
    if (before.unreadable.length === 0) {
      c.info`Every encrypted secret here can be read, so there is nothing to forget.`
      return { forgotten: [] }
    }
    const names = before.unreadable.map((u) => u.name)
    yield* checkLost(e.root.dir, storeOf(e))
    // Said before anything goes, since a missing key may only be somewhere else.
    for (const line of secretsNotices(before)) c.info`${line}`
    if (!c.bool("yes")) {
      return yield* inputf(
        `This deletes ${names.join(", ")} for good, even if the key turns up. Re-run with --yes to confirm.`
      )
    }
    yield* withOperation(
      e.root.dir,
      "forget unreadable secrets",
      forgetLost(e.root.dir, storeOf(e), Effect.ignore(e.audit.change("config", "forget", "secrets", "")))
    )
    c.info`Forgot ${names.join(", ")}.`
    sayHowToRestore(c, before)
    yield* refreshGateway(c, e.root)
    return { forgotten: names }
  })

export const secretsCommand = (): Cmd => ({
  name: "secrets",
  summary: "See whether the stored secrets are encrypted and can be read",
  sub: [
    { name: "status", summary: "Say which secrets are encrypted, and what is wrong with any", run: withEnv(status) },
    {
      name: "forget",
      summary: "Delete the secrets that can't be decrypted, because their key is gone",
      options: [{ name: "yes", alias: "y", bool: true, help: "Do not ask" }],
      run: withEnv(forget)
    }
  ]
})
