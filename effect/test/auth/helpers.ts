// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Shared by the auth tests: a store in a temporary directory, and raw SQL on it. */
import { afterAll } from "bun:test"
import { Effect, Logger, References } from "effect"
import { join } from "node:path"
import { type BrowserAccess, type Registration, registration } from "../../src/auth/access.ts"
import type { Store } from "../../src/store/handle.ts"
import { cleanUpAfterAll, close, open, run, tempDir } from "../store/helpers.ts"

const opened: Array<Store> = []

/** Closes the stores a test file opened, and removes its directories, once it is done; each file calls it. */
export const setup = () => {
  afterAll(async () => {
    for (const st of opened.splice(0)) await close(st).catch(() => {})
  })
  cleanUpAfterAll()
}

/** A fresh store, closed when the file is done. */
export const testStore = async (): Promise<Store> => {
  const st = await open(join(tempDir(), "local-base.db"))
  opened.push(st)
  return st
}

/** Runs a statement on the store's connection. */
export const sqlExec = (st: Store, q: string, ...params: ReadonlyArray<unknown>) =>
  run(Effect.asVoid(st.sql.unsafe(q, params)))

/** The first column of the first row of a query, as a number. */
export const count = async (st: Store, q: string): Promise<number> => {
  const rows = await run(st.sql.unsafe<Record<string, unknown>>(q).values)
  return Number(rows[0]?.[0])
}

/** Runs an effect: success, or the failure (never throws for a typed failure). */
export const attempt = async <A, E>(
  e: Effect.Effect<A, E>
): Promise<{ ok: true; value: A } | { ok: false; error: E }> => {
  const r = await run(Effect.result(e))
  return r._tag === "Success" ? { ok: true, value: r.success } : { ok: false, error: r.failure }
}

export const TEST_ORIGIN = "https://lb.example.com"

export const oidcReg = (id: string): Registration =>
  registration({
    kind: "oidc",
    id,
    name: "Provider " + id,
    issuer: "https://id.example.com",
    clientId: "cid",
    clientAuthentication: { kind: "none", clientSecret: "" }
  })

export const planDirect = (perms: ReadonlyArray<string>, ...regs: ReadonlyArray<Registration>): BrowserAccess => ({
  provider: { kind: "direct", teamDomain: "", audience: "", registrations: [...regs] },
  origin: TEST_ORIGIN,
  permissions: [...perms]
})

export const cloudflare = (perms: ReadonlyArray<string> = []): BrowserAccess => ({
  provider: { kind: "cloudflare-access", teamDomain: "team.cloudflareaccess.com", audience: "aud", registrations: [] },
  origin: TEST_ORIGIN,
  permissions: [...perms]
})

/** Runs an effect, capturing what it logs: each line its message and annotations, as JSON. */
export const logged = async <A, E>(e: Effect.Effect<A, E>): Promise<{ value: A; logs: string }> => {
  const lines: Array<string> = []
  const logger = Logger.make(({ message, fiber }) => {
    lines.push(`${JSON.stringify(message)} ${JSON.stringify(fiber.getRef(References.CurrentLogAnnotations))}`)
  })
  const value = await run(e.pipe(Effect.provide(Logger.layer([logger]))))
  return { value, logs: lines.join("\n") }
}

/** Makes every write of a kind to a table fail, as a database that stays busy would. */
export const failTableWrites = (st: Store, kind: string, table: string) =>
  sqlExec(st, `CREATE TRIGGER planted BEFORE ${kind} ON ${table} BEGIN SELECT RAISE(ABORT, 'planted'); END`)

/** run, with nothing logged. */
export const quiet = <A, E>(e: Effect.Effect<A, E>): Promise<A> => run(e.pipe(Effect.provide(Logger.layer([]))))

/** A runner that keeps what effects log, each line its message and annotations as JSON, across runs. */
export const capture = () => {
  const lines: Array<string> = []
  const logger = Logger.make(({ message, fiber }) => {
    lines.push(`${JSON.stringify(message)} ${JSON.stringify(fiber.getRef(References.CurrentLogAnnotations))}`)
  })
  const runner = <A, E>(e: Effect.Effect<A, E>): Promise<A> => run(e.pipe(Effect.provide(Logger.layer([logger]))))
  return { lines, runner, text: () => lines.join("\n") }
}
