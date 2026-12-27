// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, expect, setSystemTime, test } from "bun:test"
import { Effect, Logger, References } from "effect"
import { CHANGE_AUDIT_BURST, CHANGE_AUDIT_EVERY_MS, ChangeLog } from "../../src/shared/changeLog.ts"

afterEach(() => void setSystemTime())

test("a summary of held-back changes names who made them, not who made the next one", async () => {
  const lines: Array<Readonly<Record<string, unknown>>> = []
  const logger = Logger.make(({ fiber }) => void lines.push(fiber.getRef(References.CurrentLogAnnotations)))
  const log = new ChangeLog()
  const change = (id: string) =>
    log.changed("placement", { kind: "user", id }, { action: "set", targetKind: "model", targetId: `of-${id}` })
  const start = Date.now()
  setSystemTime(start)
  await Effect.runPromise(
    Effect.gen(function* () {
      for (let i = 0; i < CHANGE_AUDIT_BURST + 2; i++) yield* change("alice")
      setSystemTime(start + CHANGE_AUDIT_EVERY_MS + 1)
      yield* change("bob")
    }).pipe(Effect.provide(Logger.layer([logger])))
  )
  const [summary, next] = lines.slice(CHANGE_AUDIT_BURST)
  expect(summary).toMatchObject({ event: "audit.changes-summary", count: 2, actors: "alice=2" })
  expect(summary).not.toHaveProperty("actor_id")
  expect(next).toMatchObject({ event: "audit.placement-changed", actor_id: "bob", target_id: "of-bob" })
})
