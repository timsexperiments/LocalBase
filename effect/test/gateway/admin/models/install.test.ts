// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * An install through model management (management.go startInstall, stopInstall, StopManagement) with
 * a stand-in for the download: accepted at once, progress, completion making a first chat model the
 * default, a cancel, a failure with its reason, and a shutdown recorded as an interruption.
 */
import { expect, test } from "bun:test"
import { Deferred, Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import type { Spec } from "../../../../src/catalog/spec.ts"
import {
  CANCEL_DETAIL,
  FAILED_DETAIL,
  INTERRUPTED_DETAIL,
  type Options
} from "../../../../src/gateway/admin/models/handler.ts"
import { modelManagementAPI } from "../../../../src/gateway/admin/models/management.ts"
import type * as Install from "../../../../src/install/install.ts"
import { HTTPStatusError } from "../../../../src/install/reason.ts"
import { acquireOperation } from "../../../../src/lease/lease.ts"
import { at, call, CHAT_MODEL, newModelsHarness, OTHER_CHAT_MODEL } from "./harness.ts"

type Download = NonNullable<Options["installModel"]>

const waitFor = async (cond: () => boolean, ms = 5000) => {
  for (const deadline = Date.now() + ms; !cond(); await new Promise((r) => setTimeout(r, 5))) {
    if (Date.now() > deadline) throw new Error("timed out")
  }
}

/** Writes the model's files as an install would, reporting progress, once release is done. */
const writer =
  (release: Deferred.Deferred<void>): Download =>
  (spec: Spec, dir: string, o: Install.Options) =>
    Effect.gen(function* () {
      const a = spec.artifacts[0]!
      o.report?.({
        kind: "download-progress",
        modelId: spec.modelId,
        artifactCount: 1,
        filename: a.filename,
        index: 0,
        downloaded: 7,
        total: a.expectedSizeBytes,
        percent: 0,
        verification: "",
        phase: "downloading",
        err: undefined
      })
      yield* Deferred.await(release)
      fs.mkdirSync(dir, { recursive: true })
      for (const x of spec.artifacts) {
        fs.writeFileSync(join(dir, x.filename), "")
        fs.truncateSync(join(dir, x.filename), x.expectedSizeBytes)
      }
    })

const post = (m: Awaited<ReturnType<typeof newModelsHarness>>, id: string, action: string) =>
  call(modelManagementAPI(m.h), "POST", "/", `{"modelId":"${id}","action":"${action}"}`)

test("an install is accepted, reports progress and completes", async () => {
  const release = Deferred.makeUnsafe<void>()
  // A root whose active chat model isn't installed: the first install becomes the default.
  const m = await newModelsHarness(undefined, { installModel: writer(release) })
  const accepted = await post(m, OTHER_CHAT_MODEL, "install")
  expect(accepted.status).toBe(202)
  expect(at(accepted.json, "state")).toBe("running")
  expect(at(accepted.json, "detail")).toBe("Preparing installation")
  expect(at(accepted.json, "totalBytes")).toBeGreaterThan(0)
  await waitFor(() => m.h.operation(OTHER_CHAT_MODEL)?.detail === "download-progress")
  expect(m.h.operation(OTHER_CHAT_MODEL)?.downloadedBytes).toBe(7)
  // One install at a time.
  const second = await post(m, CHAT_MODEL, "enable")
  expect(second.status).toBe(409)
  expect(at(second.json, "error.message")).toBe("Wait for the current installation to finish.")
  Deferred.doneUnsafe(release, Effect.void)
  await Effect.runPromise(m.h.waitManagementIdle())
  const op = m.h.operation(OTHER_CHAT_MODEL)!
  expect(op.state).toBe("complete")
  expect(op.detail).toBe("Installation complete")
  expect(op.downloadedBytes).toBe(op.totalBytes)
  expect(m.llm.config().active["llm"]).toBe(OTHER_CHAT_MODEL)
  expect(m.llm.config().selected["llm"]).toContain(OTHER_CHAT_MODEL)
})

test("a cancel ends the install and keeps no error", async () => {
  const release = Deferred.makeUnsafe<void>()
  const m = await newModelsHarness(undefined, { installModel: writer(release) })
  expect((await post(m, OTHER_CHAT_MODEL, "install")).status).toBe(202)
  const cancelled = await post(m, OTHER_CHAT_MODEL, "cancel")
  expect(cancelled.status).toBe(200)
  expect(at(cancelled.json, "state")).toBe("cancelled")
  expect(at(cancelled.json, "detail")).toBe(CANCEL_DETAIL)
  expect(at(cancelled.json, "error")).toBeUndefined()
  // Sent again, it answers with how it ended.
  expect(at((await post(m, OTHER_CHAT_MODEL, "cancel")).json, "state")).toBe("cancelled")
  expect(m.llm.config().active["llm"]).toBe(CHAT_MODEL)
})

test("a cancel while the install waits for the operation lease still ends it cancelled", async () => {
  const m = await newModelsHarness(undefined, { installModel: writer(Deferred.makeUnsafe<void>()) })
  // Another operation holds the root's lease, so the install waits for it before its checks.
  const held = await Effect.runPromise(acquireOperation(m.root.dir, "test"))
  const install = post(m, OTHER_CHAT_MODEL, "install")
  await waitFor(() => m.h.operation(OTHER_CHAT_MODEL) === undefined && m.h.mgmt.installing === OTHER_CHAT_MODEL)
  const cancel = post(m, OTHER_CHAT_MODEL, "cancel")
  await new Promise((r) => setTimeout(r, 100))
  await Effect.runPromise(held.release)
  const accepted = await install
  expect(accepted.status).toBe(202)
  expect(at(accepted.json, "state")).toBe("running")
  expect(at((await cancel).json, "state")).toBe("cancelled")
  await Effect.runPromise(m.h.waitManagementIdle())
  expect(m.h.operation(OTHER_CHAT_MODEL)?.state).toBe("cancelled")
  const saved = JSON.parse(fs.readFileSync(join(m.root.dir, "runtime", "model-operations.json"), "utf8"))
  expect(saved.operations[OTHER_CHAT_MODEL].state).toBe("cancelled")
})

test("a failed install says why", async () => {
  const fail: Download = () => Effect.fail(new HTTPStatusError({ code: 401, status: "401 Unauthorized" }))
  const m = await newModelsHarness(undefined, { installModel: fail })
  expect((await post(m, OTHER_CHAT_MODEL, "install")).status).toBe(202)
  await Effect.runPromise(m.h.waitManagementIdle())
  const op = m.h.operation(OTHER_CHAT_MODEL)!
  expect(op.state).toBe("failed")
  expect(op.detail).toBe(FAILED_DETAIL)
  expect(op.error).toEqual({ reason: "gated_or_auth_required" })
  const saved = JSON.parse(fs.readFileSync(join(m.root.dir, "runtime", "model-operations.json"), "utf8"))
  expect(saved.operations[OTHER_CHAT_MODEL].error.reason).toBe("gated_or_auth_required")
})

test("a shutdown interrupts an install and records it", async () => {
  const m = await newModelsHarness(undefined, { installModel: writer(Deferred.makeUnsafe<void>()) })
  expect((await post(m, OTHER_CHAT_MODEL, "install")).status).toBe(202)
  await Effect.runPromise(m.h.stopManagement(20))
  const op = m.h.operation(OTHER_CHAT_MODEL)!
  expect(op.state).toBe("failed")
  expect(op.detail).toBe(INTERRUPTED_DETAIL)
  expect(op.error).toEqual({ reason: "interrupted" })
})
