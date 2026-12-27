import { expect, test } from "bun:test"
import { join } from "node:path"
import { zipSync } from "fflate"
import { describePublishedRelease, runtimeBinary, tarGz, tempDir } from "./lib/release-fixture"
import {
  assertWhisperReleaseAvailable,
  qualifyWhisperArchive,
  runWhisperReleaseCli,
  updateWhisperManifest,
  verifyPublishedWhisperRelease,
  verifyWhisperManifest,
  whisperManifestMatches
} from "./whisper-release"
import { whisperLicenseFilename } from "./whisper-release/contracts"

test("a valid tag names the branch that will pin it", async () => {
  const output = join(tempDir(), "github-output")
  await runWhisperReleaseCli(["validate-tag", "--tag", "whisper-v0.0.1", "--github-output", output])
  expect(await Bun.file(output).text()).toBe("tag=whisper-v0.0.1\nbranch=tim/whisper-v0.0.1-manifest\n")
})

const qualifyLinux = async (files: Record<string, Uint8Array | string>, target = "linux-x64") => {
  const directory = tempDir()
  const archive = join(directory, `whisper-server-${target}.tar.gz`)
  await Bun.write(archive, await tarGz(files))
  await qualifyWhisperArchive(target, archive, join(directory, "work"), undefined)
}

const linuxFiles = { "whisper-server": runtimeBinary("linux-x64"), [whisperLicenseFilename]: "MIT License\n" }
test.each<[string, Record<string, Uint8Array | string>, string]>([
  ["the binary and its license", linuxFiles, ""],
  [
    "the binary in a folder",
    { "nested/whisper-server": runtimeBinary("linux-x64"), [whisperLicenseFilename]: "MIT License\n" },
    "root-level whisper-server"
  ],
  ["an empty license", { ...linuxFiles, [whisperLicenseFilename]: "" }, whisperLicenseFilename],
  ["a binary for another target", { ...linuxFiles, "whisper-server": runtimeBinary("macos-arm64") }, "architecture"]
])("a Linux archive with %s", async (_, files, refusal) => {
  if (refusal) await expect(qualifyLinux(files)).rejects.toThrow(refusal)
  else await qualifyLinux(files)
})

test("each Linux archive holds a binary for its own architecture", async () => {
  await qualifyLinux({ ...linuxFiles, "whisper-server": runtimeBinary("linux-arm64") }, "linux-arm64")
  await expect(qualifyLinux(linuxFiles, "linux-arm64")).rejects.toThrow("architecture")
})

// Captured from /usr/bin/codesign --display --verbose=4 /Applications/ChatGPT.app.
const hardened = "CodeDirectory v=20500 size=764 flags=0x10000(runtime) hashes=13+7 location=embedded\n"
const signature = (team: string, codeDirectory: string) =>
  `Authority=Developer ID Application: LocalBase (${team})\n` +
  `Authority=Developer ID Certification Authority\nTeamIdentifier=${team}\n${codeDirectory}`

test.each<[string, string, string]>([
  ["our team, hardened", signature("TEAM123456", hardened), ""],
  ["another team", signature("OTHER12345", hardened), "TEAM123456"],
  [
    "our name with another team's identifier",
    signature("TEAM123456", hardened).replace("TeamIdentifier=TEAM123456", "TeamIdentifier=OTHER12345"),
    "signature team is OTHER12345"
  ],
  ["no hardened runtime", signature("TEAM123456", hardened.replace("0x10000(runtime)", "0x0(none)")), "hardened"],
  ["no code directory", signature("TEAM123456", ""), "codeDirectory"]
])("a macOS archive signed by %s", async (_, details, refusal) => {
  const directory = tempDir()
  const archive = join(directory, "whisper-server-macos-arm64.zip")
  const files = { "whisper-server": runtimeBinary("macos-arm64"), [whisperLicenseFilename]: Buffer.from("MIT\n") }
  await Bun.write(archive, zipSync(files))
  const commands: string[] = []
  const qualified = qualifyWhisperArchive(
    "macos-arm64",
    archive,
    join(directory, "work"),
    "TEAM123456",
    async (args) => {
      commands.push(args.slice(1, 3).join(" "))
      return { stdout: "", stderr: details }
    }
  )
  if (refusal) await expect(qualified).rejects.toThrow(refusal)
  else await qualified
  expect(commands).toEqual(["--verify --strict", "--display --verbose=4"])
})

describePublishedRelease({
  runtime: "whisper-server",
  tag: "whisper-v0.0.1",
  invalidTags: ["whisper-v01.0.1", "v0.0.1"],
  archives: {
    "linux-x64": { name: "whisper-server-linux-x64.tar.gz", contents: Buffer.from("linux archive") },
    "linux-arm64": { name: "whisper-server-linux-arm64.tar.gz", contents: Buffer.from("linux arm64 archive") },
    "macos-arm64": { name: "whisper-server-macos-arm64.zip", contents: Buffer.from("macos archive") }
  },
  assertAvailable: assertWhisperReleaseAvailable,
  verify: async (repository, tag, fetcher) => {
    const output = join(tempDir(), "receipt.json")
    const receipt = await verifyPublishedWhisperRelease(repository, tag, output, fetcher)
    expect(await Bun.file(output).json()).toEqual(receipt)
    return receipt
  },
  updateManifest: (manifest, receipt) => {
    expect(() => verifyWhisperManifest(manifest, receipt)).toThrow("do not match the release receipt")
    return updateWhisperManifest(manifest, receipt)
  },
  manifestMatches: whisperManifestMatches
})
