// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { Effect } from "effect"
import { join } from "node:path"
import * as B from "../../src/backends/backends.ts"
import { model, variant, of, SOURCE_DECLARED } from "../../src/models/model.ts"
import { observeTask, taskCommand, taskFile, TASK_MANAGER } from "../../src/windows/task.ts"
import pins from "../../src/windows/runtimes.json" with { type: "json" }

test("Windows routing defaults to CPU, reserves CUDA for explicit selection and matches managed pins", () => {
  const { defs, routing } = B.builtinsFor("win32")
  const reg = new B.Registry(new Map(defs), [], routing, "")
  const h = B.newHost(["cuda", "cpu"], reg, () => B.INSTALLABLE, undefined, { os: "win32", arch: "x64" })
  const m = model({
    id: "chat",
    name: "Chat",
    tasks: ["chat"],
    variants: [variant({ id: "gguf", format: of("gguf", SOURCE_DECLARED), architecture: of("qwen3", SOURCE_DECLARED) })]
  })
  expect(B.recommend(reg, m, h).backendId).toBe("llama.cpp-cpu")
  expect(B.preference(reg, h)).toHaveLength(6)
  for (const id of B.preference(reg, h)) {
    const d = reg.get(id)!
    expect(d.runtime?.managed).toBe(true)
    expect(Object.hasOwn(pins, d.runtime!.executable)).toBe(true)
    expect(B.automatic(d)).toBe(!id.endsWith("-cuda"))
  }
  expect(reg.get("crispasr-cpu")?.tasks).toEqual(["speech"])
  expect(reg.get("crispasr-cpu")?.architectures.supported).toEqual(["kokoro"])
  expect(reg.get("stable-diffusion.cpp-cuda")?.architectures.supported).toEqual([])
  expect(reg.get("stable-diffusion.cpp-cpu")?.tasks).toEqual(["image"])
  expect(B.builtinsFor("linux").defs.has("stable-diffusion.cpp-cpu")).toBe(false)
})

test("Windows NVIDIA probe keeps CPU available with missing and old drivers", async () => {
  for (const driver of [undefined, "No devices were found", "551.60", "551.61", "591.44\r\n"]) {
    const result = await Effect.runPromise(
      B.probeAccelerators({
        goos: "win32",
        run: (cmd) => {
          expect(cmd.toLowerCase()).toEndWith("\\system32\\nvidia-smi.exe")
          return Effect.succeed(driver)
        }
      }).pipe(Effect.provide(BunServices.layer))
    )
    expect(result).toEqual(Number(driver) >= 551.61 ? ["cuda", "cpu"] : ["cpu"])
  }
})

const root = join("LocalBase", "the user's data")
const metadata = {
  root,
  manager: TASK_MANAGER,
  platform: "win32",
  unitName: "LocalBase-123",
  serviceId: "LocalBase-123",
  definitionPath: taskFile(root)
}
test("scheduler arguments keep paths out of the script and register a per-user task", () => {
  const exe = join(root, "local-base.exe")
  const script = taskCommand(metadata, "start", exe).at(-1)!
  expect(script).not.toContain(root)
  const data = script.match(/FromBase64String\('([^']+)'\)/)![1]!
  expect(JSON.parse(Buffer.from(data, "base64").toString())).toEqual({ root, name: metadata.serviceId, program: exe })
  expect(script).toContain("$d.Principal.UserId=$user")
  expect(script).toContain("$a.Arguments='--windows-task'")
  expect(script).toContain("$principal -ne $user")
})
test("scheduler reports a failed launch separately from a stopped or new task", async () => {
  const observe = (stdout: string) =>
    Effect.runPromise(observeTask(() => Effect.succeed({ stdout, stderr: "", code: 0 }), metadata))
  for (const [response, state] of [
    ["missing", "missing"],
    ["1:0:-1", "stopped"],
    ["2:1:0", "queued"],
    ["3:1:267011", "stopped"],
    ["3:1:1", "failed"],
    ["3:1:-1073741515", "failed"],
    ["4:1:267009", "running"]
  ] as const) {
    const o = await observe(response + "\r\n")
    expect(o.state).toBe(state)
    expect(o.failed).toBe(state === "failed")
    expect(o.active).toBe(state === "running" || state === "queued")
  }
  await expect(observe("unrecognized")).rejects.toThrow("Unexpected Task Scheduler response")
})
