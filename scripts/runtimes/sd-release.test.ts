import { expect, test } from "bun:test"
import { zipSync } from "fflate"
import { describePublishedRelease, runtimeBinary, runtimeRequirements, tarGz, tempDir } from "./lib/release-fixture"
import { validateSdArchiveEntries, validateSdBinaryArchitecture } from "./sd-release"
import { sdManifestMatches, updateSdManifest } from "./sd-release/manifest"
import { assertSdReleaseAvailable, verifyPublishedSdRelease } from "./sd-release/published-release"

const provenance = JSON.stringify({
  version: 1,
  sources: [
    {
      name: "stable-diffusion.cpp",
      revision: "07a85c74cb08cda3aa176f688c5d8f522615e2b9",
      sha256: "a1850648d5fd6e12b23d8f290023563c7dad74ec64302d9ce6862ab880f3d819",
      url: "https://example.test/stable-diffusion.cpp"
    },
    {
      name: "ggml",
      revision: "e20c3a14aa70ee84ca58499814206dd08d8026bc",
      sha256: "3dde7c76c0dc2bce436ab16258baafbf3f1a1dbf933a3583ca32471aadb0e160",
      url: "https://example.test/ggml"
    },
    {
      name: "libwebp",
      revision: "0c9546f7efc61eac7f79ae115c3f99c91c21c443",
      sha256: "6cb433070b4461179067b0901a682e4e14b220354fc35884c1b1315adedefc99",
      url: "https://example.test/libwebp"
    },
    {
      name: "libwebm",
      revision: "5bf12267eea773a32fcf4949de52b0add158a8d5",
      sha256: "294049a03d35e4480a94a5ced96c80ebfd4114554966709c8c97de4f19bd941a",
      url: "https://example.test/libwebm"
    }
  ],
  patches: [
    { name: "inline-wav-audio.patch", sha256: "a".repeat(64) },
    { name: "require-gpu-pci.patch", sha256: "b".repeat(64) },
    { name: "precompiled-metal-library.patch", sha256: "c".repeat(64) },
    { name: "require-key.patch", sha256: "d".repeat(64) },
    { name: "remove-samplers.patch", sha256: "e".repeat(64) },
    { name: "remove-gemma-vocabulary.patch", sha256: "f".repeat(64) }
  ],
  runtimeRequirements
})

const packagedFiles = {
  "sd-server": runtimeBinary("linux-x64"),
  "SOURCE.sd-server.json": provenance,
  "LICENSE.AGPL-3.0.txt": "license",
  "LICENSE.Apache-2.0.txt": "license",
  "LICENSE.GPL-3.0.txt": "license",
  "LICENSE.borrowed-code.txt": "license",
  "LICENSE.darts-clone.txt": "license",
  "LICENSE.ggml.txt": "license",
  "LICENSE.libwebm.txt": "license",
  "LICENSE.libwebp.txt": "license",
  "LICENSE.nlohmann-json.txt": "license",
  "LICENSE.oniguruma.txt": "license",
  "LICENSE.stable-diffusion.cpp.txt": "license",
  "LICENSE.utf8proc.txt": "license"
}
const validate = (files: Record<string, Uint8Array | string>) =>
  validateSdArchiveEntries(
    "linux-x64",
    Object.entries(files).map(([name, contents]) => ({ name, type: "file", bytes: Buffer.from(contents) }))
  )

test("an archive holds the binary, its provenance and every license", () => {
  expect<Uint8Array>(validate(packagedFiles)).toEqual(runtimeBinary("linux-x64"))
  for (const name of Object.keys(packagedFiles).filter((file) => file.startsWith("LICENSE."))) {
    const unlicensed = Object.fromEntries(Object.entries(packagedFiles).filter(([file]) => file !== name))
    expect(() => validate(unlicensed), name).toThrow("12 required license files")
  }
  const otherRevision = provenance.replace("07a85c74", "00000000")
  expect(() => validate({ ...packagedFiles, "SOURCE.sd-server.json": otherRevision })).toThrow("source provenance")
})

test("a binary must be built for its target", () => {
  validateSdBinaryArchitecture("linux-x64", runtimeBinary("linux-x64"))
  validateSdBinaryArchitecture("macos-arm64", runtimeBinary("macos-arm64"))
  expect(() => validateSdBinaryArchitecture("macos-arm64", runtimeBinary("linux-x64"))).toThrow("architecture")
})

const macosArchive = (source: string) => zipSync({ "SOURCE.sd-server.json": Buffer.from(source) })
describePublishedRelease({
  runtime: "sd-server",
  tag: "sd-server-v0.0.1",
  invalidTags: ["sd-v0.0.1", "sd-server-v00.0.1", "sd-server-v0.1"],
  archives: {
    "linux-x64": {
      name: "sd-server-linux-x64.tar.gz",
      contents: await tarGz({ "SOURCE.sd-server.json": provenance })
    },
    "macos-arm64": { name: "sd-server-macos-arm64.zip", contents: macosArchive(provenance) }
  },
  otherFiles: { "SOURCE.sd-server.json": provenance },
  refusals: [
    [
      "an archive built from other sources",
      { "sd-server-macos-arm64.zip": macosArchive(provenance.replace("aaaa", "bbbb")) },
      "source identity does not match"
    ]
  ],
  assertAvailable: assertSdReleaseAvailable,
  verify: async (repository, tag, fetcher) => {
    const output = `${tempDir()}/receipt.json`
    const receipt = await verifyPublishedSdRelease(repository, tag, output, fetcher)
    expect(await Bun.file(output).json()).toEqual(receipt)
    return receipt
  },
  updateManifest: updateSdManifest,
  manifestMatches: sdManifestMatches
})
