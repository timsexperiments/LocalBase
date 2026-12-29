import { expect, test } from "bun:test"
import { zipSync } from "fflate"
import { registerTtsServerTool } from "./build-tts-server"
import { describePublishedRelease, runtimeBinary, runtimeRequirements, tarGz, tempDir } from "./lib/release-fixture"
import { validateTtsArchiveEntries, validateTtsBinaryArchitecture } from "./tts-release"
import { ttsManifestMatches, updateTtsManifest } from "./tts-release/manifest"
import { assertTtsReleaseAvailable, verifyPublishedTtsRelease } from "./tts-release/published-release"

const provenance = JSON.stringify({
  version: 1,
  sources: [
    {
      name: "llama.cpp",
      tag: "b10839",
      revision: "0cae43063cf15170e91a2ff4d034da0ecef4a1b2",
      sha256: "5425569b37eb461bf82feba00f765fdb8624d7a0bf4719320282d6f0895f379f",
      url: "https://example.test/llama.cpp"
    }
  ],
  localSources: [
    { name: "CMakeLists.txt", sha256: "a".repeat(64) },
    { name: "tts-server.cpp", sha256: "b".repeat(64) }
  ],
  runtimeRequirements
})

test("tts-server is registered beside llama-tts exactly once", () => {
  const upstream = "    add_subdirectory(run)\n    add_subdirectory(tts)\n    add_subdirectory(mtmd)\n"
  const registered = registerTtsServerTool(upstream)
  expect(registered).toBe(upstream.replace("(tts)\n", "(tts)\n    add_subdirectory(tts-server)\n"))
  expect(() => registerTtsServerTool("    add_subdirectory(run)\n")).toThrow("exactly once")
  expect(() => registerTtsServerTool(registered)).toThrow("already registers")
})

const packagedFiles = {
  "tts-server": runtimeBinary("linux-x64"),
  "SOURCE.tts-server.json": provenance,
  "LICENSE.borrowed-code.txt": "license",
  "LICENSE.cpp-httplib.txt": "license",
  "LICENSE.llama.cpp.txt": "license",
  "LICENSE.llamafile.txt": "license",
  "LICENSE.nlohmann-json.txt": "license",
  "LICENSE.rotate-bits.txt": "license"
}
const validate = (files: Record<string, Uint8Array | string>) =>
  validateTtsArchiveEntries(
    "linux-x64",
    Object.entries(files).map(([name, contents]) => ({ name, type: "file", bytes: Buffer.from(contents) }))
  )

test("an archive holds the binary, its provenance and every license", () => {
  expect<Uint8Array>(validate(packagedFiles)).toEqual(runtimeBinary("linux-x64"))
  const { "LICENSE.llama.cpp.txt": _, ...unlicensed } = packagedFiles
  expect(() => validate(unlicensed)).toThrow("6 required license files")
  const otherTag = provenance.replace("b10839", "b1")
  expect(() => validate({ ...packagedFiles, "SOURCE.tts-server.json": otherTag })).toThrow("source provenance")
})

test("a binary must be built for its target", () => {
  validateTtsBinaryArchitecture("linux-x64", runtimeBinary("linux-x64"))
  validateTtsBinaryArchitecture("macos-arm64", runtimeBinary("macos-arm64"))
  expect(() => validateTtsBinaryArchitecture("macos-arm64", runtimeBinary("linux-x64"))).toThrow("architecture")
})

const macosArchive = (source: string) => zipSync({ "SOURCE.tts-server.json": Buffer.from(source) })
describePublishedRelease({
  runtime: "tts-server",
  tag: "tts-server-v0.0.1",
  invalidTags: ["tts-v0.0.1", "tts-server-v00.0.1", "tts-server-v0.1", "sd-server-v0.0.1"],
  archives: {
    "linux-x64": {
      name: "tts-server-linux-x64.tar.gz",
      contents: await tarGz({ "SOURCE.tts-server.json": provenance })
    },
    "macos-arm64": { name: "tts-server-macos-arm64.zip", contents: macosArchive(provenance) }
  },
  otherFiles: { "SOURCE.tts-server.json": provenance },
  refusals: [
    [
      "an archive built from other sources",
      { "tts-server-macos-arm64.zip": macosArchive(provenance.replace("aaaa", "cccc")) },
      "source identity does not match"
    ]
  ],
  assertAvailable: assertTtsReleaseAvailable,
  verify: async (repository, tag, fetcher) => {
    const output = `${tempDir()}/receipt.json`
    const receipt = await verifyPublishedTtsRelease(repository, tag, output, fetcher)
    expect(await Bun.file(output).json()).toEqual(receipt)
    return receipt
  },
  updateManifest: updateTtsManifest,
  manifestMatches: ttsManifestMatches
})
