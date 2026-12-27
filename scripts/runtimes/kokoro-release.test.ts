import { describe, expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseArguments } from "../../runtimes/kokoro/cli"
import { digestFile, packageFiles, parseInventory, verifyInventory } from "../../runtimes/kokoro/inventory"
import sources from "../../runtimes/kokoro/sources.json"
import { MAX_SAMPLES, pcm16Wav } from "../../runtimes/kokoro/wav"
import {
  archiveName,
  kokoroInvocation,
  requiredBunNotices,
  requiredKokoroLicenses,
  verifyBunNotices,
  verifyDependencyLicenses,
  verifyKokoroLicenses
} from "./kokoro-package-contract"
import {
  assertUnpublished,
  kokoroManifestMatches,
  updateKokoroManifest,
  verifyPublished,
  verifyRegistryPackage
} from "./kokoro-release"
import { describePublishedRelease, tarGz, tempDir, type Target } from "./lib/release-fixture"
import { validateSpeechWav } from "./lib/speech-wav"

describe("the package's notices", () => {
  const releaseNotices = join(import.meta.dir, "release-notices")

  test.each([
    ["license", requiredKokoroLicenses, verifyKokoroLicenses],
    ["Bun notice", requiredBunNotices, verifyBunNotices]
  ] as const)("need the text of every %s", async (_, names, verify) => {
    const root = tempDir()
    for (const name of names) await writeFile(join(root, name), "text")
    await verify(root)
    await writeFile(join(root, names[1]!), "")
    await expect(verify(root)).rejects.toThrow(names[1])
    await rm(join(root, names[1]!))
    await expect(verify(root)).rejects.toThrow(names[1])
  })

  test("are in the repository for the pinned Bun", async () => {
    expect(await Bun.file(join(releaseNotices, `bun-${sources.bunVersion}.txt`)).exists()).toBe(true)
    await verifyBunNotices(join(releaseNotices, "native"))
  })

  test.each([
    ["(MIT OR CC0-1.0)", "CC0-1.0"],
    [undefined, "no declared license"]
  ])("refuse a dependency licensed %p", async (license, reason) => {
    const root = tempDir()
    await writeFile(join(root, "LICENSE.MIT.txt"), "MIT terms")
    await expect(verifyDependencyLicenses(root, [{ name: "dependency", license }])).rejects.toThrow(reason)
  })
})

describe("speech", () => {
  test("becomes PCM16 WAV", () => {
    const wav = pcm16Wav(new Float32Array([-1, -0.5, 0, 0.5, 1]))
    expect(validateSpeechWav(wav).sampleCount).toBe(5)
    expect([...new Int16Array(wav.buffer.slice(44))]).toEqual([-32768, -16384, 0, 16384, 32767])
    expect(validateSpeechWav(pcm16Wav(new Float32Array(MAX_SAMPLES))).sampleCount).toBe(MAX_SAMPLES)
  })

  test.each([
    ["no samples", new Float32Array()],
    ["too many samples", new Float32Array(MAX_SAMPLES + 1)],
    ["NaN", new Float32Array([NaN])],
    ["infinity", new Float32Array([Infinity])],
    ["a sample past full scale", new Float32Array([1.01])]
  ])("is refused with %s", (_, samples) => {
    expect(() => pcm16Wav(samples)).toThrow()
  })
})

describe("an installed package", () => {
  const installed = async () => {
    const root = tempDir()
    await mkdir(join(root, "node_modules"))
    await writeFile(join(root, "cli.js"), "sidecar", { mode: 0o644 })
    await writeFile(join(root, "node_modules/native.node"), "prebuilt", { mode: 0o644 })
    const inventory = { version: 1, target: "linux-x64", files: await packageFiles(root) }
    await writeFile(join(root, "inventory.json"), JSON.stringify(inventory))
    return { root, inventory, trusted: await digestFile(join(root, "inventory.json")) }
  }

  test("matches the inventory of its release", async () => {
    const { root, inventory, trusted } = await installed()
    expect((await verifyInventory(root, trusted)).files).toHaveLength(2)
    const escaping = { ...inventory, files: [{ ...inventory.files[0], path: "../escape" }] }
    expect(() => parseInventory(escaping)).toThrow("Unsafe")
  })

  test.each<[string, (root: string) => Promise<unknown>, string]>([
    ["a rewritten inventory", (root) => writeFile(join(root, "inventory.json"), "{}"), "pinned release"],
    ["a changed file", (root) => writeFile(join(root, "cli.js"), "tampered"), "integrity"],
    ["a file made executable", (root) => chmod(join(root, "cli.js"), 0o755), "integrity"],
    ["an added file", (root) => writeFile(join(root, "node_modules/external.js"), "x"), "file set"],
    ["a missing file", (root) => rm(join(root, "node_modules/native.node")), "file set"],
    [
      "a link",
      async (root) => {
        await rm(join(root, "cli.js"))
        await symlink("/etc/passwd", join(root, "cli.js"))
      },
      "links"
    ]
  ])("won't run with %s", async (_, tamper, reason) => {
    const { root, trusted } = await installed()
    await tamper(root)
    await expect(
      kokoroInvocation({
        packageDirectory: root,
        privateDirectory: "/tmp/private",
        inventorySha256: trusted,
        arguments: ["smoke"]
      })
    ).rejects.toThrow(reason)
  })

  test("runs from its own folder, with a clean environment", async () => {
    const { root, trusted } = await installed()
    const files = ["--model", "/tmp/model", "--prompt", "/tmp/private/prompt", "--output", "/tmp/private/output"]
    const { command, env } = await kokoroInvocation({
      packageDirectory: root,
      privateDirectory: "/tmp/private",
      inventorySha256: trusted,
      arguments: ["generate", ...files]
    })
    expect(command.slice(0, 5)).toEqual([
      join(root, "kokoro-tts"),
      "--no-install",
      "--no-env-file",
      `--config=${join(root, "bunfig.toml")}`,
      join(root, "cli.js")
    ])
    expect(env).toEqual({
      PATH: "/tmp/private/empty-path",
      HOME: "/tmp/private",
      TMPDIR: "/tmp/private",
      LANG: "C",
      LC_ALL: "C"
    })
    expect(parseArguments(command.slice(5))).toMatchObject({
      kind: "generate",
      voice: "af_heart",
      inventorySha256: trusted
    })
  })

  const digest = ["--inventory-sha256", "a".repeat(64)]
  const generate = ["generate", "--model", "/model", "--prompt", "/prompt", "--output", "/output"]
  test.each([
    ["no inventory digest", ["smoke"]],
    ["an unknown voice", [...generate, ...digest, "--voice", "harbor"]],
    ["the digest twice", [...generate, ...digest, ...digest]],
    ["a relative path", [...generate, ...digest].map((arg) => (arg === "/model" ? "model" : arg))]
  ])("refuses arguments with %s", (_, args) => {
    expect(parseArguments(["smoke", ...digest]).kind).toBe("smoke")
    expect(parseArguments([...generate, ...digest]).kind).toBe("generate")
    expect(() => parseArguments(args)).toThrow()
  })
})

const registryArchive = await tarGz({ "prebuilt/native.node": "prebuilt" })
const integrity = `sha512-${createHash("sha512").update(registryArchive).digest("base64")}`
test.each<[string, (root: string) => Promise<unknown>, string, string]>([
  ["exactly what the registry has", async () => {}, integrity, ""],
  ["another integrity than the lock's", async () => {}, `sha512-${"a".repeat(88)}`, "integrity"],
  ["an executable prebuilt", (root) => chmod(join(root, "native.node"), 0o755), integrity, "differs from registry"],
  [
    "a changed prebuilt",
    (root) => writeFile(join(root, "native.node"), "planted!"),
    integrity,
    "differs from registry"
  ],
  ["an added file", (root) => writeFile(join(root, "added.js"), "x"), integrity, "Unexpected installed"]
])("a dependency with %s", async (_, change, locked, refusal) => {
  const root = tempDir()
  await writeFile(join(root, "native.node"), "prebuilt", { mode: 0o644 })
  await change(root)
  const dependency = { root, name: "native-fixture", version: "1.0.0", license: "MIT", integrity: locked }
  const verified = verifyRegistryPackage(dependency, registryArchive)
  if (refusal) await expect(verified).rejects.toThrow(refusal)
  else await verified
})

const tag = "kokoro-v0.0.1"
const archive = (target: Target) => ({ name: archiveName(target), contents: Buffer.from(`${target} archive`) })
const archives = { "macos-arm64": archive("macos-arm64"), "linux-x64": archive("linux-x64") }
const pin = (target: Target, change: object = {}) => ({
  target,
  assetName: archives[target].name,
  expectedSizeBytes: archives[target].contents.length,
  sha256: createHash("sha256").update(archives[target].contents).digest("hex"),
  inventorySha256: "b".repeat(64),
  format: "tar.gz",
  stripComponents: 0,
  ...change
})
const releaseManifest = (linux: object, releaseTag = tag) => ({
  "kokoro-runtime-manifest.json": JSON.stringify({
    version: 1,
    tag: releaseTag,
    runtimes: { "macos-arm64": pin("macos-arm64"), "linux-x64": linux }
  })
})

describePublishedRelease({
  runtime: "kokoro-tts",
  tag,
  invalidTags: ["kokoro-v0.0", "v0.0.2", "kokoro-v0.0.2-rc1", "kokoro-v0.0.2/x"],
  archives,
  otherFiles: releaseManifest(pin("linux-x64")),
  refusals: [
    ["a manifest for another tag", releaseManifest(pin("linux-x64"), "kokoro-v0.0.2"), "tag"],
    ["a manifest naming another archive", releaseManifest(pin("linux-x64", { assetName: "other.tar.gz" })), ""],
    ["a manifest giving Linux the macOS archive", releaseManifest(pin("macos-arm64")), ""],
    ["a manifest with another digest", releaseManifest(pin("linux-x64", { sha256: "a".repeat(64) })), "immutable"]
  ],
  assertAvailable: async (repository, tag, fetcher) => {
    using _ = spyOn(globalThis, "fetch").mockImplementation(fetcher as typeof fetch)
    await assertUnpublished(repository, tag)
  },
  verify: verifyPublished,
  updateManifest: (manifest, receipt) => {
    const updated = updateKokoroManifest(manifest, receipt)
    for (const { tier, runtimes } of updated.targets)
      if (tier === "managed") expect(runtimes["kokoro-tts"]).toMatchObject({ inventorySha256: "b".repeat(64) })
    return updated
  },
  manifestMatches: kokoroManifestMatches
})
