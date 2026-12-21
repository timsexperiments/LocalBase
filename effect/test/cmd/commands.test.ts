// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase: keys_scopes_test.go, doctor_status_test.go, config_test.go, config_unreadable_test.go,
// activation_failed_test.go, models_status_test.go (show status, defaults, NVIDIA lines),
// test_seams_test.go (hostFor)
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { UnreadableSettings } from "../../src/cmd/busy.ts"
import { activationFailed, readConfigIfPresent } from "../../src/cmd/config.ts"
import { gpuLines } from "../../src/cmd/doctor.ts"
import { hostFor, TestHost } from "../../src/cmd/env.ts"
import { detectSpecs, specs } from "../../src/memory/specs.ts"
import { hardwareStatus } from "../../src/memory/status.ts"
import { configuredRoot, roomyHost, runApp, sandbox, run } from "./harness.ts"

const box = sandbox()

describe("keys_scopes_test.go", () => {
  test("TestKeyScopesAreTrimmedAndCanonical", async () => {
    const root = await configuredRoot(box.path())
    const r = await runApp([
      "--root",
      root,
      "--json",
      "keys",
      "create",
      "--name",
      "k",
      "--scopes",
      " keys:read , inference:chat"
    ])
    expect(r.code).toBe(0)
    const env = JSON.parse(r.stdout.split("\n")[0] ?? "")
    expect(env.data.key.scopes).toEqual(["inference:chat", "keys:read"])
    const bad = await runApp([
      "--root",
      root,
      "keys",
      "create",
      "--name",
      "k2",
      "--scopes",
      "keys:read,keys:everything"
    ])
    expect(bad.code).toBe(2)
    expect(bad.out).toContain(`scopes: Invalid option: expected one of "inference:chat"|`)
  })
})

describe("doctor_status_test.go", () => {
  test("TestDoctorSaysTheHardwareStatus", async () => {
    const root = await configuredRoot(box.path())
    const r = await runApp(["--root", root, "doctor"])
    const want = "Status: " + hardwareStatus(await run(detectSpecs())) + "\n"
    expect(r.code).toBe(0)
    expect(r.out).toContain(want)
  })
})

describe("config_test.go", () => {
  test("TestUnreadableSettingsAreNotShownAsDefaults", async () => {
    const root = await configuredRoot(box.path())
    const db = join(root, "local-base.db")
    for (const suffix of ["-wal", "-shm"]) rmSync(db + suffix, { force: true })
    writeFileSync(db, "this isn't a database, and is long enough that SQLite reads it as a header to reject", {
      mode: 0o600
    })
    for (const args of [["doctor"], ["models", "show", "qwen3.5-4b-q4_k_m"]]) {
      const r = await runApp(["--root", root, ...args])
      expect({ args, code: r.code === 0 }).toEqual({ args, code: false })
      expect(r.out.includes("Could not read") || r.out.includes("never finished")).toBe(true)
      expect(r.out).not.toContain("Parallel Slots: auto")
    }
  })
})

describe("config_unreadable_test.go", () => {
  test.skipIf(process.getuid?.() === 0)("TestAnUnreadableDatabaseIsNotAMissingOne", async () => {
    const dir = box.path()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, "local-base.db"), "x", { mode: 0o600 })
    chmodSync(dir, 0o600) // no search permission: stat fails with EACCES
    try {
      const got = await run(Effect.result(readConfigIfPresent(dir, undefined)))
      expect(got._tag).toBe("Failure")
      if (got._tag === "Failure") {
        expect(got.failure).toBeInstanceOf(UnreadableSettings)
        expect(
          got.failure instanceof Error && got.failure.message.startsWith(`Could not read the settings of ${dir}: `)
        ).toBe(true)
      }
    } finally {
      chmodSync(dir, 0o700)
    }
    const nothing = join(box.path(), "nothing")
    expect(existsSync(join(nothing, "local-base.db"))).toBe(false)
    const missing = await run(readConfigIfPresent(nothing, undefined))
    expect(missing.cfg).toBeUndefined()
  })
})

describe("activation_failed_test.go", () => {
  test("TestActivationFailedSaysARestartIsOwedIfItCouldNotRecordThat", () => {
    let got = activationFailed(new Error("no answer"), undefined).message
    expect(got).toContain("no answer")
    expect(got).toContain("Retry local-base restart")
    expect(got).not.toContain("couldn't be recorded")
    got = activationFailed(new Error("no answer"), new Error("database is locked")).message
    for (const want of ["no answer", "couldn't be recorded", "database is locked", "Run local-base restart"]) {
      expect(got).toContain(want)
    }
  })
})

describe("models_status_test.go", () => {
  // `models show` reports Enabled and Default from the saved configuration, not fresh defaults.
  test("TestModelsShowStatusFromSavedConfig", async () => {
    const root = await configuredRoot(box.path())
    const pref = "qwen3.6-35b-a3b-iq4_nl_xl"
    const other = "qwen3.8-27b-q4_k_m"
    const unselected = "clef-q4_k_m"
    const set = await runApp([
      "--root",
      root,
      "configure",
      "--llm-models",
      `qwen3.5-4b-q4_k_m,${other},${pref}`,
      "--active-llm",
      pref
    ])
    expect(set.code).toBe(0)
    for (const [id, want] of [
      [pref, "Not installed · Enabled · Default"],
      [other, "Not installed · Enabled"],
      [unselected, "Not installed · Disabled"],
      ["qwen3.5-4b-q4_k_m", "Not installed · Enabled"]
    ] as const) {
      const r = await runApp(["--root", root, "models", "show", id])
      expect(r.code).toBe(0)
      let status = ""
      for (const l of r.out.split("\n")) {
        const t = l.trim()
        if (t.startsWith("Status:")) status = t.slice("Status:".length).trim()
      }
      expect({ id, status }).toEqual({ id, status: want })
      const js = await runApp(["--root", root, "--json", "models", "show", id])
      const env = JSON.parse(js.stdout.split("\n")[0] ?? "")
      expect(env.data.status.enabled).toBe(want.includes("Enabled"))
      expect(env.data.status.default).toBe(want.includes("Default"))
    }
  })

  // configure --default-llm-models with two or more models leaves activeLlmModel as it is; one sets it.
  test("TestConfigureDefaultsLeaveActive", async () => {
    const root = await configuredRoot(box.path())
    const big = "qwen3.6-35b-a3b-iq4_nl_xl"
    const small = "qwen3.5-4b-q4_k_m"
    expect(
      (await runApp(["--root", root, "configure", "--llm-models", `${small},${big}`, "--active-llm", small])).code
    ).toBe(0)
    const active = async () => {
      const r = await runApp(["--root", root, "config", "show"])
      for (const l of r.out.split("\n")) {
        if (l.startsWith("activeLlmModel = ")) return l.slice("activeLlmModel = ".length).replaceAll('"', "")
      }
      return ""
    }
    expect((await runApp(["--root", root, "configure", "--default-llm-models", `${big},${small}`])).code).toBe(0)
    expect(await active()).toBe(small)
    expect((await runApp(["--root", root, "configure", "--default-llm-models", big])).code).toBe(0)
    expect(await active()).toBe(big)
  })

  test("TestDoctorNVIDIALines", () => {
    const s = specs({
      osName: "Ubuntu",
      gpuName: "NVIDIA GeForce RTX 3060",
      nvidiaGpus: [{ name: "NVIDIA GeForce RTX 3060", memoryMiB: 12288 }]
    })
    const got = gpuLines(s, [
      { index: 0, name: "NVIDIA GeForce RTX 3060", freeBytes: 11899 * 2 ** 20, totalBytes: 12288 * 2 ** 20 }
    ]).join("\n")
    for (const want of [
      "NVIDIA GPU 0: NVIDIA GeForce RTX 3060, 11.6 GB free of 12.0 GB",
      "planned against its free memory (0.5 GB kept free)"
    ]) {
      expect(got).toContain(want)
    }
    expect(got).not.toContain("Discrete Memory")
    expect(got).not.toContain("not qualified")
    const two = gpuLines({ ...s, nvidiaGpus: [...s.nvidiaGpus, { name: "NVIDIA A10", memoryMiB: 23028 }] }, []).join(
      "\n"
    )
    expect(two).toContain("CUDA_VISIBLE_DEVICES")
    const mac = gpuLines(specs({ gpuName: "Apple M4 Max GPU", isAppleSilicon: true, gpuVramGb: 64 }), []).join("\n")
    expect(mac).toContain("Unified Memory")
    expect(mac).toContain("does not apply")
    expect(mac).not.toContain("NVIDIA")
  })
})

describe("test_seams_test.go", () => {
  // A command gets the host a test put in the App's Context, and this computer's without one.
  test("TestHostForTakesTheContextsHost", async () => {
    const fixed = roomyHost()
    expect(await run(hostFor.pipe(Effect.provideService(TestHost, fixed)))).toBe(fixed)
    const real = await run(hostFor)
    expect(real).not.toBe(fixed)
    expect(real).toBeDefined()
  })
})
