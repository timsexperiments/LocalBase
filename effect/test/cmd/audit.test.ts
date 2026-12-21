// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase/audit_rest_test.go: the tests of this unit's commands and env (TestAnOddTargetIsNotLogged,
// TestAServiceCommandOnTheDefaultRootIsRefusedInATest, TestScratchRootsGetNoInstalledNotice,
// TestReadEnvHasTheRootsAuditLog).
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import * as audit from "../../src/audit/audit.ts"
import { readEnv } from "../../src/cmd/readenv.ts"
import * as root from "../../src/root/root.ts"
import { configuredRoot, runApp, sandbox, run } from "./harness.ts"

const box = sandbox()

const lines = (dir: string): Array<Record<string, unknown>> => {
  const file = join(dir, "logs", "audit.jsonl")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l))
}
const attr = (l: Record<string, unknown> | undefined, k: string): unknown => {
  const a = l?.["attributes"]
  return typeof a === "object" && a !== null ? (a as Record<string, unknown>)[k] : undefined
}

describe("audit_rest_test.go", () => {
  // A target from a file someone else wrote is only logged in the shape of an id.
  test("TestAnOddTargetIsNotLogged", async () => {
    const r = await run(root.init(box.path()))
    const a = audit.make(r, { write: () => undefined })
    await run(a.change("imports", "add-definition", "model", 'x\n{"eventName":"audit.forged-changed"}'))
    await run(a.change("imports", "add-definition", "model", "ok.id-1"))
    const got = lines(r.dir)
    expect(got.length).toBe(2)
    expect(attr(got[0], "target_id")).toBe("")
    expect(attr(got[1], "target_id")).toBe("ok.id-1")
    expect(got[0]?.["eventName"]).toBe("audit.imports-changed")
  })

  // A test can't reach the installed service, whatever it asks, and what happened is on the record.
  // HOME is the sandbox's, so the default root here is a scratch one too.
  test("TestAServiceCommandOnTheDefaultRootIsRefusedInATest", async () => {
    const saved = process.env["XDG_RUNTIME_DIR"]
    process.env["XDG_RUNTIME_DIR"] = box.path("runtime")
    try {
      const def = join(process.env["HOME"] ?? "", ".local", "share", "local-base")
      expect(def.startsWith(box.dir)).toBe(true)
      for (const [args, said, event] of [
        [["stop"], "This stops the installed LocalBase service.", "audit.service-stopped"],
        [["restart"], "This restarts the installed LocalBase service.", "audit.service-restarted"],
        [["start"], "", "audit.service-started"]
      ] as const) {
        const r = await runApp(args)
        expect(r.code).not.toBe(0)
        expect(r.out).toContain("A test tried to manage the service on the default root")
        if (said !== "") expect(r.out).toContain(said)
        const raw = readFileSync(join(def, "logs", "audit.jsonl"), "utf8")
          .trim()
          .split("\n")
        const last = raw.filter((l) => l.includes(event)).at(-1) ?? ""
        for (const want of [`"result":"failed"`, `"actor_kind":"cli"`, `"service_id":"`, `"root":"`]) {
          expect(last).toContain(want)
        }
      }
    } finally {
      if (saved === undefined) delete process.env["XDG_RUNTIME_DIR"]
      else process.env["XDG_RUNTIME_DIR"] = saved
    }
  })

  // Nothing to say on a root that isn't the installed one, and uninstall says its record goes too.
  test("TestScratchRootsGetNoInstalledNotice", async () => {
    const dir = await configuredRoot(box.path())
    const r = await runApp(["--root", dir, "uninstall", "--yes"])
    expect(r.code).toBe(0)
    expect(r.out).not.toContain("installed LocalBase service")
    expect(r.out).toContain("Its audit log goes with it.")
  })

  // An env from readEnv has its root's audit log, as openEnv's does.
  test("TestReadEnvHasTheRootsAuditLog", async () => {
    const dir = await configuredRoot(box.path())
    const before = lines(dir).length
    await run(
      Effect.scoped(Effect.flatMap(readEnv(dir, true), (e) => e.audit.change("models", "forget-peaks", "model", "m")))
    )
    const got = lines(dir)
    expect(got.length).toBe(before + 1)
    expect(got.at(-1)?.["eventName"]).toBe("audit.models-changed")
    expect(attr(got.at(-1), "target_id")).toBe("m")
  })
})
