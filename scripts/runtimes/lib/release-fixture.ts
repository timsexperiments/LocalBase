// What the runtime release tests share: archives with real binary headers, a GitHub release served
// from memory, and describePublishedRelease, the checks every published runtime release must pass.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "fflate"
import { pack } from "tar-stream"
import { linuxRequirements } from "./linux-floor"
import { parseManagedRuntimeManifest, type RuntimeName } from "./manifest"
import { repositoryManifestPath } from "./paths"

export type Target = "linux-x64" | "macos-arm64"
type Fetcher = (input: string | URL | Request) => Promise<Response>
type RuntimeManifest = ReturnType<typeof parseManagedRuntimeManifest>
type Contents = Uint8Array | string

const REPOSITORY = "timsexperiments/LocalBase"

const directories: string[] = []
afterAll(() => directories.forEach((directory) => rmSync(directory, { recursive: true, force: true })))

export const tempDir = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "localbase-release-"))
  directories.push(directory)
  return directory
}

const toBytes = (contents: Contents) => new Uint8Array(Buffer.from(contents as Uint8Array))
const sha256 = (contents: Contents) => new Bun.CryptoHasher("sha256").update(contents).digest("hex")

export const runtimeBinary = (target: Target | "linux-arm64"): Uint8Array => {
  const bytes = new Uint8Array(32)
  if (target === "macos-arm64") bytes.set([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0, 0, 1])
  else {
    bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1])
    bytes[18] = target === "linux-x64" ? 0x3e : 0xb7
  }
  return bytes
}

export const tarGz = async (entries: Record<string, Contents>): Promise<Uint8Array> => {
  const archive = pack()
  for (const [name, contents] of Object.entries(entries)) archive.entry({ name, mode: 0o644 }, Buffer.from(contents))
  archive.finalize()
  return gzipSync(new Uint8Array(await new Response(archive as unknown as ReadableStream).arrayBuffer()))
}

export const runtimeRequirements = {
  "linux-x64": linuxRequirements,
  "macos-arm64": {
    buildBaseline: "macOS 14 arm64",
    gpu: "Apple Metal",
    systemLibraries: "macOS system frameworks"
  }
}

const githubRelease = (tag: string, files: Record<string, Contents>) => ({
  id: 42,
  tag_name: tag,
  draft: false,
  prerelease: false,
  assets: Object.entries(files).map(([name, contents]) => ({
    name,
    size: toBytes(contents).length,
    digest: `sha256:${sha256(contents)}`,
    browser_download_url: `https://github.com/${REPOSITORY}/releases/download/${tag}/${name}`
  }))
})

type GithubRelease = ReturnType<typeof githubRelease>

const checksumFile = (archives: Record<string, Contents>) =>
  Object.entries(archives)
    .map(([name, contents]) => `${sha256(contents)}  ${name}\n`)
    .join("")

interface Receipt {
  releaseId: number
}

interface Archive {
  name: string
  contents: Uint8Array
}

export interface PublishedRuntime<R extends Receipt> {
  runtime: RuntimeName
  tag: string
  invalidTags: ReadonlyArray<string>
  archives: Record<Target, Archive> & { "linux-arm64"?: Archive }
  otherFiles?: Record<string, Contents>
  /** Changes to the published files that this runtime's own checks must refuse, with the reason. */
  refusals?: ReadonlyArray<[string, Record<string, Contents>, string]>
  assertAvailable: (repository: string, tag: string, fetcher: Fetcher) => Promise<void>
  verify: (repository: string, tag: string, fetcher: Fetcher) => Promise<R>
  updateManifest: (manifest: unknown, receipt: R) => RuntimeManifest
  manifestMatches: (manifest: unknown, receipt: R) => boolean
}

export const describePublishedRelease = <R extends Receipt>(published: PublishedRuntime<R>) => {
  const { tag, archives, runtime } = published
  const linux = archives["linux-x64"]
  const everyArchive = Object.values(archives)
  const publishedFiles = (changes: Record<string, Contents> = {}): Record<string, Contents> => {
    const files: Record<string, Contents> = {
      ...Object.fromEntries(everyArchive.map(({ name, contents }) => [name, contents])),
      ...published.otherFiles,
      ...changes
    }
    const checksums = checksumFile(Object.fromEntries(everyArchive.map(({ name }) => [name, files[name]!])))
    return { "checksums.txt": checksums, ...files }
  }
  const verify = (
    files: Record<string, Contents> = publishedFiles(),
    change: (release: GithubRelease) => void = () => {},
    downloads = files
  ) => {
    const release = githubRelease(tag, files)
    change(release)
    return published.verify(REPOSITORY, tag, async (input) => {
      const url = String(input)
      if (url.endsWith(`/releases/tags/${tag}`)) return Response.json(release)
      const contents = downloads[url.split("/").at(-1)!]
      return contents === undefined ? new Response(null, { status: 404 }) : new Response(toBytes(contents))
    })
  }

  describe(`a published ${runtime} release`, () => {
    test("is pinned in the manifest, and no other runtime changes", async () => {
      const before: RuntimeManifest = await Bun.file(repositoryManifestPath).json()
      const receipt = await verify()
      expect(receipt.releaseId).toBe(42)
      expect(published.manifestMatches(before, receipt)).toBe(false)
      const after = published.updateManifest(structuredClone(before), receipt)
      expect(published.manifestMatches(after, receipt)).toBe(true)

      const pins: unknown[] = []
      for (const [index, target] of after.targets.entries()) {
        const { [runtime]: pin, ...others } = target.runtimes as Record<string, unknown>
        const { [runtime]: replaced, ...originals } = before.targets[index]!.runtimes as Record<string, unknown>
        expect(others).toEqual(originals)
        const key = `${target.platform === "darwin" ? "macos" : target.platform}-${target.architecture}`
        const archive = (archives as Record<string, Archive | undefined>)[key]
        if (archive === undefined) {
          expect(pin).toEqual(replaced)
          continue
        }
        const { name, contents } = archive
        pins.push(pin)
        expect(pin).toMatchObject({
          tag,
          assetName: name,
          url: `https://github.com/${REPOSITORY}/releases/download/${tag}/${name}`,
          expectedSizeBytes: contents.length,
          sha256: sha256(contents),
          format: name.endsWith(".zip") ? "zip" : "tar.gz"
        })
        expect(pin).not.toHaveProperty("pendingPublication")
      }
      expect(pins).toHaveLength(everyArchive.length)
    })

    const tampered = new Uint8Array(linux.contents.length)
    const checksumsWith = (linuxArchive: Record<string, Contents>) =>
      checksumFile({
        ...linuxArchive,
        ...Object.fromEntries(everyArchive.filter((a) => a !== linux).map(({ name, contents }) => [name, contents]))
      })
    const wrongChecksums = checksumsWith({ [linux.name]: tampered })
    test.each<[string, () => Promise<unknown>]>([
      [
        "an archive whose bytes changed",
        () => verify(publishedFiles(), undefined, { ...publishedFiles(), [linux.name]: tampered })
      ],
      [
        "a checksums.txt that isn't the one GitHub recorded",
        () => {
          const reordered = String(publishedFiles()["checksums.txt"]).split("\n").reverse().join("\n").trim() + "\n"
          return verify(publishedFiles(), undefined, { ...publishedFiles(), "checksums.txt": reordered })
        }
      ],
      ["an archive checksums.txt disagrees with", () => verify(publishedFiles({ "checksums.txt": wrongChecksums }))],
      ["an archive missing from checksums.txt", () => verify(publishedFiles({ "checksums.txt": checksumsWith({}) }))],
      ["an extra asset", () => verify(publishedFiles({ "extra.bin": "x" }))],
      ["a missing asset", () => verify(publishedFiles(), (release) => release.assets.pop())],
      ...["checksums.txt", linux.name].map((name): [string, () => Promise<unknown>] => [
        `${name} hosted elsewhere`,
        () =>
          verify(publishedFiles(), (release) => {
            release.assets.find((asset) => asset.name === name)!.browser_download_url = `https://example.com/${name}`
          })
      ]),
      [
        "a malformed digest",
        () => verify(publishedFiles(), (release) => void (release.assets[0]!.digest = "sha256:not-a-digest"))
      ],
      ["a draft", () => verify(publishedFiles(), (release) => void (release.draft = true))],
      ["a prerelease", () => verify(publishedFiles(), (release) => void (release.prerelease = true))],
      ["another tag", () => verify(publishedFiles(), (release) => void (release.tag_name = `${tag}1`))]
    ])("is refused with %s", async (_, attempt) => {
      await expect(attempt()).rejects.toThrow()
    })

    if (published.refusals)
      test.each([...published.refusals])("is refused with %s", async (_, changes, reason) => {
        await expect(verify(publishedFiles(changes))).rejects.toThrow(reason)
      })

    test.each([
      ["neither a release nor a git tag has it", {}, true],
      ["a release has it", { releases: 200 }, false],
      ["a git tag has it", { git: 200 }, false],
      ["GitHub can't say", { releases: 500 }, false]
    ])("may use a tag when %s: %#", async (_, statuses: { releases?: number; git?: number }, free) => {
      const attempt = published.assertAvailable(REPOSITORY, tag, async (input) =>
        Response.json({}, { status: (String(input).includes("/git/") ? statuses.git : statuses.releases) ?? 404 })
      )
      if (free) await attempt
      else await expect(attempt).rejects.toThrow()
    })

    test.each([...published.invalidTags])("can't be tagged %s", async (invalid) => {
      const nothingPublished: Fetcher = async () => new Response(null, { status: 404 })
      await expect(published.assertAvailable(REPOSITORY, invalid, nothingPublished)).rejects.toThrow()
    })
  })
}
