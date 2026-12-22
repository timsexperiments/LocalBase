// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What model management's own steps write and publish. */
import { expect, test } from "bun:test"
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { FAILED_DETAIL, PARTIAL_KEPT_DETAIL } from "../../../../src/library/management.ts"
import { cloneConfig, type Config } from "../../../../src/store/config.ts"
import { newModelsHarness } from "./harness.ts"

const overrideHost = (c: Config) =>
  Effect.sync(() => {
    c.llmHost = "override.example"
  })

const savedHost = async (m: Awaited<ReturnType<typeof newModelsHarness>>) =>
  (await Effect.runPromise(m.store.loadConfig())).llmHost

// The finding: a management change published the saved configuration, so an override from the
// environment or a serve flag disappeared from the running gateway after an unrelated change.
test("a management change keeps the running overrides", async () => {
  const m = await newModelsHarness(overrideHost)
  const over = cloneConfig(m.llm.config())
  await Effect.runPromise(overrideHost(over))
  m.llm.setConfig(over)
  const before = await savedHost(m)
  await Effect.runPromise(
    m.h.management.updateConfig((c) => {
      c.parallel = "2"
      return Result.succeed(undefined)
    })
  )
  const got = m.llm.config()
  expect(got.llmHost).toBe("override.example")
  expect(got.parallel).toBe("2")
  expect(await savedHost(m)).toBe(before)
})

// What another process saved still arrives with a management change, as it did.
test("a management change publishes what was saved elsewhere", async () => {
  const m = await newModelsHarness(overrideHost)
  const saved = await Effect.runPromise(m.store.loadConfig())
  saved.hfToken = "saved-elsewhere"
  await Effect.runPromise(m.store.saveConfig(saved))
  await Effect.runPromise(m.h.management.updateConfig(() => Result.succeed(undefined)))
  const got = m.llm.config()
  expect(got.hfToken).toBe("saved-elsewhere")
  expect(got.llmHost).toBe("override.example")
})

// With no overrides it is the saved configuration.
test("a management change with no overrides publishes the saved configuration", async () => {
  const m = await newModelsHarness()
  await Effect.runPromise(
    m.h.management.updateConfig((c) => {
      c.parallel = "3"
      return Result.succeed(undefined)
    })
  )
  expect(m.llm.config().parallel).toBe("3")
})

// A failed install says it can go on only when there is a part to go on from.
test("a failed install mentions a part only when one was kept", async () => {
  const m = await newModelsHarness()
  const spec = m.cat.all().find((c) => c.artifacts.length > 0)!
  const failed = "Installation failed. Check storage, network access, and catalog verification."
  expect(FAILED_DETAIL).toBe(failed)
  expect(m.h.management.failedInstallDetail(spec)).toBe(failed)
  const dir = m.root.modelsDir(spec.kind)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const part = join(dir, spec.artifacts[0]!.filename) + ".partial"
  fs.writeFileSync(part, "", { mode: 0o600 })
  // An empty part: nothing to go on from.
  expect(m.h.management.failedInstallDetail(spec)).toBe(failed)
  fs.writeFileSync(part, "some", { mode: 0o600 })
  const want =
    failed +
    " The downloaded part is kept, so installing again continues from it (or starts over if the file has changed)."
  expect(PARTIAL_KEPT_DETAIL.length).toBeGreaterThan(0)
  expect(m.h.management.failedInstallDetail(spec)).toBe(want)
})
