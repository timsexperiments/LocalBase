// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** host.go: the accelerator probe, the device id, the host and its install labels (no Go tests). */
import { expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { ConfigProvider, Effect } from "effect"
import { createHash } from "node:crypto"
import { hostname } from "node:os"
import * as B from "../../src/backends/backends.ts"

const run = <A, E>(e: Effect.Effect<A, E, BunServices.BunServices>, env: Record<string, string> = {}): Promise<A> =>
  Effect.runPromise(
    e.pipe(Effect.provide(BunServices.layer), Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))))
  )

const never = () => Effect.succeed(undefined)

test("accelerators", async () => {
  expect(await run(B.probeAccelerators({ goos: "darwin", goarch: "arm64", run: never }))).toEqual(["metal", "cpu"])
  expect(await run(B.probeAccelerators({ goos: "darwin", goarch: "amd64", run: never }))).toEqual(["cpu"])
  expect(await run(B.probeAccelerators({ goos: "freebsd", run: never }))).toEqual(["cpu"])
  const asked: Array<string> = []
  const linux = (gpu: string, loader: boolean, icd: ReadonlyArray<string>) =>
    run(
      B.probeAccelerators({
        goos: "linux",
        run: (name, args) => {
          asked.push([name, ...args].join(" "))
          return Effect.succeed(gpu === "" ? undefined : gpu)
        },
        exists: (p) => loader && p === "/usr/lib64/libvulkan.so.1",
        readDir: (d) => (d === "/etc/vulkan/icd.d" ? icd : [])
      })
    )
  expect(await linux("GPU 0: NVIDIA A100 (UUID: x)\n", true, ["nvidia.json"])).toEqual(["cuda", "vulkan", "cpu"])
  expect(asked[0]).toBe("nvidia-smi -L")
  expect(await linux("No devices were found\n", true, ["x.txt"])).toEqual(["cpu"])
  expect(await linux("", false, ["radeon.json"])).toEqual(["cpu"])
})

const hashOf = (raw: string) =>
  createHash("sha256")
    .update("localbase-device:" + raw)
    .digest()
    .subarray(0, 16)
    .toString("hex")

test("device id", async () => {
  expect(await run(B.deviceId({ goos: "linux" }), { LOCALBASE_DEVICE_ID: "planted" })).toBe("planted")
  const ioreg = `+-o J314sAP  <class IOPlatformExpertDevice>\n    "IOPlatformUUID" = "ABCD-1234"\n`
  expect(await run(B.deviceId({ goos: "darwin", run: () => Effect.succeed(ioreg) }))).toBe(hashOf("ABCD-1234"))
  const files: Record<string, string> = { "/var/lib/dbus/machine-id": " m-1 \n", "/etc/machine-id": "\n" }
  expect(await run(B.deviceId({ goos: "linux", readFile: (p) => files[p] }))).toBe(hashOf("m-1"))
  expect(await run(B.deviceId({ goos: "linux", readFile: () => undefined }))).toBe(hashOf("hostname:" + hostname()))
  expect(await run(B.deviceId({ goos: "darwin", run: never }))).toHaveLength(32)
})

test("new host", () => {
  const reg = B.loadSync("")
  const h = B.newHost(
    ["metal", "cpu"],
    reg,
    (d) => (d.id === "llama.cpp-metal" ? B.INSTALLED : d.runtime?.managed === true ? B.INSTALLABLE : B.MISSING),
    (d) => d.id !== "crispasr-metal" && d.id !== "llama.cpp-cpu",
    { os: "darwin", arch: "arm64" }
  )
  expect(h.install["llama.cpp-metal"]).toBe(B.INSTALLED)
  expect(h.unpinned).toEqual({ "crispasr-metal": true })
  expect(h.unpackaged).toEqual({ "llama.cpp-cpu": true })
  expect(B.installLabel(h, "llama.cpp-metal")).toBe("installed")
  expect(B.installLabel(h, "crispasr-metal")).toBe("installs on first use")
  expect(B.installLabel(h, "llama.cpp-cpu")).toBe("not installed (no managed package yet)")
  expect(B.installLabel(h, "llama.cpp-cuda")).toBe("not installed")
  expect(B.installLabel(h, "constructor")).toBe("not installed")
  // Without a package list nothing is marked.
  const plain = B.newHost(["cpu"], reg, () => B.MISSING, undefined)
  expect([plain.unpinned, plain.unpackaged]).toEqual([{}, {}])
  expect(B.goArch()).toBe(process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : "")
})
