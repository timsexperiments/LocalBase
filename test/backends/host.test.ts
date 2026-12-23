// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What this computer is: its accelerators, its id, and what is installed on it. */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { hostname } from "node:os"
import * as B from "../../src/backends/backends.ts"
import { run, setEnv, sha256 } from "../effects.ts"

const says = (output: string | undefined) => () => Effect.succeed(output)

test.each([
  ["darwin", "arm64", ["metal", "cpu"]],
  ["darwin", "amd64", ["cpu"]],
  ["freebsd", "amd64", ["cpu"]]
])("%s on %s has %p", async (goos, goarch, accelerators) => {
  expect(await run(B.probeAccelerators({ goos, goarch, run: says(undefined) }))).toEqual(accelerators)
})

test.each([
  ["GPU 0: NVIDIA A100 (UUID: x)\n", true, ["nvidia.json"], ["cuda", "vulkan", "cpu"]],
  ["No devices were found\n", true, ["not-a-driver.txt"], ["cpu"]],
  [undefined, false, ["radeon.json"], ["cpu"]]
])("Linux where nvidia-smi says %p, with a Vulkan loader: %p and drivers %p", async (smi, loader, icd, found) => {
  const probed = B.probeAccelerators({
    goos: "linux",
    run: (name, args) => Effect.succeed([name, ...args].join(" ") === "nvidia-smi -L" ? smi : undefined),
    exists: (path) => loader && path === "/usr/lib64/libvulkan.so.1",
    readDir: (dir) => (dir === "/etc/vulkan/icd.d" ? icd : [])
  })
  expect(await run(probed)).toEqual(found)
})

test("a device's id is a hash of what its system calls it, or the one it is given", async () => {
  const hashOf = (raw: string) => sha256(`localbase-device:${raw}`).slice(0, 32)
  const files: Record<string, string> = { "/var/lib/dbus/machine-id": " m-1 \n", "/etc/machine-id": "\n" }
  const ioreg = `+-o J314sAP\n    "IOPlatformUUID" = "ABCD-1234"\n`
  expect(await run(B.deviceId({ goos: "darwin", run: says(ioreg) }))).toBe(hashOf("ABCD-1234"))
  expect(await run(B.deviceId({ goos: "darwin", run: says(undefined) }))).toHaveLength(32)
  expect(await run(B.deviceId({ goos: "linux", readFile: (path) => files[path] }))).toBe(hashOf("m-1"))
  expect(await run(B.deviceId({ goos: "linux", readFile: () => undefined }))).toBe(hashOf(`hostname:${hostname()}`))
  setEnv({ LOCALBASE_DEVICE_ID: "planted" })
  expect(await run(B.deviceId({ goos: "linux" }))).toBe("planted")
})

test("each backend is installed, installs on first use, or has no package", () => {
  const h = B.newHost(
    ["metal", "cpu"],
    B.loadSync(""),
    (d) => (d.id === "llama.cpp-metal" ? B.INSTALLED : d.runtime?.managed === true ? B.INSTALLABLE : B.MISSING),
    (d) => d.id !== "crispasr-metal" && d.id !== "llama.cpp-cpu",
    { os: "darwin", arch: "arm64" }
  )
  expect(h).toMatchObject({ unpinned: { "crispasr-metal": true }, unpackaged: { "llama.cpp-cpu": true } })
  const labels = ["llama.cpp-metal", "crispasr-metal", "llama.cpp-cpu", "llama.cpp-cuda", "constructor"]
  expect(labels.map((id) => B.installLabel(h, id))).toEqual([
    "installed",
    "installs on first use",
    "not installed (no managed package yet)",
    "not installed",
    "not installed"
  ])
})
