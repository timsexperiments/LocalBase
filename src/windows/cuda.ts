// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { lstatSync, readFileSync } from "node:fs"
import { join } from "node:path"

// Both pinned CUDA 12 builds ship ggml-cuda in the main archive and these three
// libraries separately. The main archive hash alone cannot identify the installed set.
const DLLS = ["ggml-cuda.dll", "cublas64_12.dll", "cublasLt64_12.dll", "cudart64_12.dll"]

export function cudaReceipt(dir: string, sha256: string) {
  const files: Record<string, number> = {}
  for (const dll of DLLS) {
    const file = lstatSync(join(dir, dll), { throwIfNoEntry: false })
    if (!file?.isFile() || file.size === 0) throw Error("Missing Windows CUDA library " + dll)
    files[dll] = file.size
  }
  return { sha256, files }
}

// A cheap completeness check for backend discovery. The installer verifies the
// cryptographic hashes of both archives before writing the receipt.
export function cudaComplete(dir: string, name: string, sha256: string): boolean {
  try {
    const record = JSON.parse(readFileSync(join(dir, ".managed-binaries.json"), "utf8")).runtimes[name].cuda
    if (record?.sha256 !== sha256) return false
    const actual = cudaReceipt(dir, sha256)
    return DLLS.every((dll) => record.files[dll] === actual.files[dll])
  } catch {
    return false
  }
}
