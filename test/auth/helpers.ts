// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Shared by the auth tests: stores, configurations, policies, and what an effect logs. */
import { afterAll } from "bun:test"
import { Effect, Logger, References } from "effect"
import { join } from "node:path"
import { type BrowserAccess, type Registration, registration } from "../../src/auth/access.ts"
import { type Identity, resolvePolicy } from "../../src/auth/decision.ts"
import { binding, type Policy, type Role } from "../../src/auth/policy.ts"
import { applyPolicy } from "../../src/auth/policyStore.ts"
import type { Store } from "../../src/store/handle.ts"
import { cleanUpAfterAll, close, open, run, tempDir } from "../store/helpers.ts"

const opened: Array<Store> = []

/** Closes the stores a test file opened and removes its directories once it is done; each file calls it. */
export const setup = () => {
  afterAll(async () => {
    for (const st of opened.splice(0)) await close(st).catch(() => {})
  })
  cleanUpAfterAll()
}

export const testStore = async (): Promise<Store> => {
  const st = await open(join(tempDir(), "local-base.db"))
  opened.push(st)
  return st
}

export const sqlExec = (st: Store, q: string, ...params: ReadonlyArray<unknown>) =>
  run(Effect.asVoid(st.sql.unsafe(q, params)))

/** The first column of a query's first row. */
export const value = async (st: Store, q: string): Promise<unknown> =>
  (await run(st.sql.unsafe<Record<string, unknown>>(q).values))[0]?.[0]

export const count = async (st: Store, q: string): Promise<number> => Number(await value(st, q))

export const attempt = async <A, E>(
  e: Effect.Effect<A, E>
): Promise<{ ok: true; value: A } | { ok: false; error: E }> => {
  const r = await run(Effect.result(e))
  return r._tag === "Success" ? { ok: true, value: r.success } : { ok: false, error: r.failure }
}

/** The tag of an effect's failure, or "ok". */
export const outcome = async (e: Effect.Effect<unknown, { readonly _tag: string }>): Promise<string> => {
  const r = await attempt(e)
  return r.ok ? "ok" : r.error._tag
}

/** Makes SQLite refuse one kind of write to a table. */
export const refuseWrites = (st: Store, kind: "UPDATE" | "DELETE", table: string) =>
  sqlExec(
    st,
    `CREATE TRIGGER refused_${table} BEFORE ${kind} ON ${table} BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
  )

export const quiet = <A, E>(e: Effect.Effect<A, E>): Promise<A> => run(e.pipe(Effect.provide(Logger.layer([]))))

export type Runner = typeof quiet

/** A runner that keeps what effects log: each line its level, message and annotations. */
export const capture = () => {
  const lines: Array<string> = []
  const logger = Logger.make(({ logLevel, message, fiber }) => {
    const annotations = fiber.getRef(References.CurrentLogAnnotations)
    lines.push(`${logLevel} ${JSON.stringify(message)} ${JSON.stringify(annotations)}`)
  })
  const runner: Runner = (e) => run(e.pipe(Effect.provide(Logger.layer([logger]))))
  const events = (event: string) => lines.filter((l) => l.includes(`"event":"${event}"`))
  return { lines, runner, events, text: () => lines.join("\n") }
}

export const TEST_ORIGIN = "https://lb.example.com"
export const ISSUER = "https://id.example.com"

export const oidcReg = (id: string, issuer = ISSUER, name = "Provider " + id): Registration =>
  registration({
    kind: "oidc",
    id,
    name,
    issuer,
    clientId: "cid",
    clientAuthentication: { kind: "none", clientSecret: "" }
  })

export const magicReg = (id = "email") => registration({ kind: "magic-link", id, name: "Email" })

export const direct = (permissions: ReadonlyArray<string>, ...registrations: Array<Registration>): BrowserAccess => ({
  provider: { kind: "direct", teamDomain: "", audience: "", registrations },
  origin: TEST_ORIGIN,
  permissions: [...permissions]
})

export const cloudflare = (permissions: ReadonlyArray<string> = []): BrowserAccess => ({
  provider: { kind: "cloudflare-access", teamDomain: "team.cloudflareaccess.com", audience: "aud", registrations: [] },
  origin: TEST_ORIGIN,
  permissions: [...permissions]
})

export const role = (name: string, ...permissions: Array<string>): Role => ({ name, description: "", permissions })

export const policy = (roles: Array<Role>, bindings: Policy["bindings"] = [], defaultRole?: string): Policy => ({
  roles,
  bindings,
  defaultRole
})

export const byEmail = (role: string, email: string, issuer = "") => binding({ kind: "email", role, email, issuer })
export const byDomain = (role: string, domain: string, issuer = "") =>
  binding({ kind: "email-domain", role, domain, issuer })
export const bySubject = (role: string, issuer: string, subject: string) =>
  binding({ kind: "subject", role, issuer, subject })

export const identity = (issuer: string, subject: string, verifiedEmail = ""): Identity => ({
  issuer,
  subject,
  verifiedEmail
})

/** Roles chat and boss (who manages access), and a boss by subject, so invitations are allowed. */
export const chatAndBoss = (...bindings: Policy["bindings"]): Policy =>
  policy(
    [role("chat", "inference:chat"), role("boss", "access:manage")],
    [bySubject("boss", ISSUER, "boss"), ...bindings]
  )

export const storeWith = async (p: Policy): Promise<Store> => {
  const st = await testStore()
  await run(applyPolicy(st, p))
  return st
}

/** What the policy lets an identity do. */
export const permissionsOf = async (st: Store, id: Identity, claim = true): Promise<Array<string>> =>
  (await run(resolvePolicy(st, id, claim)))?.permissions ?? []
