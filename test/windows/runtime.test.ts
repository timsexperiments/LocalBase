// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { randomBytes } from "node:crypto"
import { extractZip } from "../../src/runtime/archive.ts"
import { cudaReceipt, cudaComplete } from "../../src/windows/cuda.ts"
import { zipped } from "../upgrade/helpers.ts"

const dirs: string[] = []
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "LocalBase ZIP "))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test("Windows runtime extraction streams multiple chunks and refuses a second archive overwriting the executable", async () => {
  const dir = temp(),
    archive = join(dir, "server.zip"),
    runtime = join(dir, "runtime")
  const bytes = randomBytes(2 * 1024 * 1024)
  writeFileSync(archive, zipped("Release/whisper-server.exe", bytes))
  await extractZip(archive, runtime, 1)
  const exe = join(runtime, "whisper-server.exe")
  expect(readFileSync(exe).equals(bytes)).toBe(true)
  writeFileSync(archive, zipped("whisper-server.exe", Buffer.from("replacement")))
  await expect(extractZip(archive, runtime, 0)).rejects.toThrow()
  expect(readFileSync(exe).equals(bytes)).toBe(true)
})

test("runtime archives enforce size, CRC and cancellation", async () => {
  const dir = temp(),
    file = join(dir, "archive.zip")
  const b = Buffer.from(zipped("foo.dll", Buffer.from("aaaa")))
  const row = b.readUInt32LE(b.length - 6)
  b.writeUInt32LE(0, row + 16)
  writeFileSync(file, b)
  await expect(extractZip(file, join(dir, "crc"), 0)).rejects.toThrow("checksum")
  b.writeUInt32LE(1, row + 24)
  writeFileSync(file, b)
  await expect(extractZip(file, join(dir, "size"), 0)).rejects.toThrow("not a valid zip")
  await expect(extractZip(file, join(dir, "abort"), 0, AbortSignal.abort())).rejects.toThrow()
  expect(existsSync(join(dir, "abort"))).toBe(false)
})

test("CUDA discovery requires the current companion pin and every bundled library", () => {
  const dir = temp(),
    name = "llama-server-cuda",
    sha256 = "e".repeat(64)
  const libs = ["ggml-cuda.dll", "cublas64_12.dll", "cublasLt64_12.dll", "cudart64_12.dll"]
  for (const dll of libs) writeFileSync(join(dir, dll), "data")
  expect(cudaComplete(dir, name, sha256)).toBe(false)
  writeFileSync(
    join(dir, ".managed-binaries.json"),
    JSON.stringify({ runtimes: { [name]: { cuda: cudaReceipt(dir, sha256) } } })
  )
  expect(cudaComplete(dir, name, sha256)).toBe(true)
  expect(cudaComplete(dir, name, "a".repeat(64))).toBe(false)
  for (const dll of libs) {
    const p = join(dir, dll)
    writeFileSync(p, "x")
    expect(cudaComplete(dir, name, sha256)).toBe(false)
    rmSync(p)
    expect(cudaComplete(dir, name, sha256)).toBe(false)
    writeFileSync(p, "data")
  }
})
