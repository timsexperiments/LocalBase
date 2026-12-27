import { $ } from "bun"
import { availableParallelism } from "node:os"
import { join } from "node:path"
import { assertLinuxFloor } from "./lib/linux-floor"
import { whisperLicenseFilename } from "./whisper-release/contracts"

const WHISPER_SOURCE = {
  revision: "23ee03506a91ac3d3f0071b40e66a430eebdfa1d",
  archiveSha256: "c8b0de473e9ec47a74bdf6104425c709261beeada8d6d7c1fec7432be701d032"
}
const archiveUrl = `https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/${WHISPER_SOURCE.revision}`
const workspace = process.env.GITHUB_WORKSPACE
const root = workspace ? join(workspace, "build-whisper") : ""
const archivePath = root ? join(root, "whisper.cpp.tar.gz") : ""
const sourcePath = root ? join(root, `whisper.cpp-${WHISPER_SOURCE.revision}`) : ""
const buildPath = root ? join(root, "build") : ""
const outputPath = root ? join(root, "whisper-server") : ""
const licenseOutputPath = root ? join(root, whisperLicenseFilename) : ""

function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return crypto.subtle
    .digest("SHA-256", bytes)
    .then((digest) => Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""))
}

async function main() {
  if (process.env.GITHUB_ACTIONS !== "true" || !workspace) {
    throw new Error("Whisper source builds run only in GitHub Actions release jobs.")
  }

  console.log(`Downloading whisper.cpp at ${WHISPER_SOURCE.revision}...`)
  const response = await fetch(archiveUrl)
  if (!response.ok) {
    throw new Error(`Failed to download whisper.cpp source: HTTP ${response.status}.`)
  }

  const archive = new Uint8Array(await response.arrayBuffer())
  const actualSha256 = await sha256(archive)
  if (actualSha256 !== WHISPER_SOURCE.archiveSha256) {
    throw new Error(
      `whisper.cpp source checksum mismatch: expected ${WHISPER_SOURCE.archiveSha256}, received ${actualSha256}.`
    )
  }

  await $`rm -rf ${root}`
  await $`mkdir -p ${root}`
  await Bun.write(archivePath, archive)

  console.log("Extracting verified whisper.cpp source...")
  await $`tar --extract --gzip --file ${archivePath} --directory ${root}`

  // require-gpu-pci only matters for Vulkan; precompiled-metal-library embeds a
  // build-time metallib so macOS cold starts skip the runtime shader compile.
  const patchNames =
    process.platform === "linux"
      ? ["require-gpu-pci.patch", "require-key.patch"]
      : process.platform === "darwin"
        ? ["precompiled-metal-library.patch", "require-key.patch"]
        : []
  // The source lives inside the checkout, so without its own repository
  // `git apply` resolves paths against the outer worktree and silently skips
  // every hunk of a git-format patch.
  await $`git -C ${sourcePath} init --quiet`
  for (const patchName of patchNames) {
    const patch = join(workspace, "scripts/runtimes/whisper-patches", patchName)
    await $`git -C ${sourcePath} apply --check ${patch}`
    await $`git -C ${sourcePath} apply ${patch}`
  }

  const optionalVulkan = join(root, "liboptional-vulkan.a")
  if (process.platform === "linux") {
    const object = join(root, "optional-vulkan.o")
    await $`cc -O2 -Wall -Wextra -Werror -c ${join(workspace, "scripts/runtimes/linux/optional-vulkan.c")} -o ${object}`
    await $`ar rcs ${optionalVulkan} ${object}`
  }

  console.log("Configuring whisper-server...")
  const platformFlags =
    process.platform === "linux"
      ? ["-DGGML_NATIVE=OFF", "-DGGML_VULKAN=ON", `-DVulkan_LIBRARY=${optionalVulkan}`]
      : process.platform === "darwin"
        ? ["-DGGML_METAL_EMBED_PRECOMPILED=ON", "-DGGML_METAL_MACOSX_VERSION_MIN=14.0"]
        : []
  await $`cmake -S ${sourcePath} -B ${buildPath} -DCMAKE_BUILD_TYPE=Release -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON -DBUILD_SHARED_LIBS=OFF ${platformFlags}`

  console.log("Building whisper-server...")
  await $`cmake --build ${buildPath} --config Release --target whisper-server --parallel ${availableParallelism()}`

  const binaryPath = join(buildPath, "bin", "whisper-server")
  if (!(await Bun.file(binaryPath).exists())) {
    throw new Error("The Whisper build completed without a whisper-server binary.")
  }

  await Bun.write(outputPath, Bun.file(binaryPath))
  await Bun.write(licenseOutputPath, Bun.file(join(sourcePath, "LICENSE")))
  await $`chmod +x ${outputPath}`
  if (process.platform === "linux") {
    await assertLinuxFloor(outputPath, ["libgomp.so.1"])
    await $`bun run ${join(workspace, "scripts/runtimes/test-whisper-gpu.ts")} ${sourcePath} ${outputPath}`
  }
  console.log(`Built verified whisper-server: ${outputPath}`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
