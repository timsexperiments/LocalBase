// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// Installing a runtime's program: the pinned download, unpacking it, and its support files.
import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { extractTarGz, extractZip } from "../../src/runtime/archive.ts"
import { ensureBinary, executable, mergeMisaki, supportPath } from "../../src/runtime/binaries.ts"
import { ARCH } from "../../src/runtime/target.ts"
import { failureOf, run, serveLocal, setEnv, sha256, sleep } from "../effects.ts"
import { tempDir } from "../tempDirs.ts"
import { type Entry, tarGz, zip } from "./archives.ts"

type Answer = (request: Request) => Response | Promise<Response>

/** Installs from a manifest of `families` whose files `answer` serves; the last part of each URL is its path. */
const installer = (answer: Answer, families: Record<string, object>) => {
  const { url } = serveLocal(answer)
  const defaults = { tag: "v0", expectedSizeBytes: 10, sha256: "0".repeat(64), format: "tar.gz", stripComponents: 1 }
  const runtimes = Object.fromEntries(
    Object.entries(families).map(([family, pinned]) => {
      const assetName = `${family}.tar.gz`
      return [family, { ...defaults, assetName, url: `https://example.invalid/${assetName}`, ...pinned }]
    })
  )
  const target = { platform: process.platform, architecture: ARCH, runtimes }
  return {
    fetchURL: (from: string) => url + from.slice(from.lastIndexOf("/")),
    manifest: JSON.stringify({ targets: [target] })
  }
}

const source = (name: string, body: string) => ({
  url: `https://example.invalid/${name}`,
  expectedSizeBytes: body.length,
  sha256: sha256(body)
})

const merge = (gold: string, silver: string) => {
  const dir = tempDir()
  fs.writeFileSync(join(dir, "gold"), gold)
  fs.writeFileSync(join(dir, "silver"), silver)
  return mergeMisaki(join(dir, "gold"), join(dir, "silver")) as string
}

test("a runtime is installed from its pinned files only, reused, and repaired", async () => {
  const archive = tarGz([
    { name: "pkg/crispasr", body: "#!/bin/sh\n" },
    { name: "pkg/libextra.dylib", body: "lib" },
    { name: "../escape", body: "x" }
  ])
  const gold = `{"b":"gold","10":"x","a":["g"]}`
  const silver = `{"a":"silver","c":"s","2":1.50}`
  const merged = merge(gold, silver)
  expect(merged).toBe(`{"2":1.5,"10":"x","b":"gold","a":["g"],"c":"s"}\n`)
  const served: Record<string, Uint8Array<ArrayBuffer> | string> = {
    "/crispasr.tar.gz": archive,
    "/gold.json": gold,
    "/silver.json": silver
  }
  let hits = 0
  const answer: Answer = (request) => {
    hits++
    return new Response(served[new URL(request.url).pathname])
  }
  const support = {
    ...{ filename: "misaki-merged.json", sha256: sha256(merged), derivation: "misaki-gold-first-union" },
    sources: [source("gold.json", gold), source("silver.json", silver)]
  }
  const pinned = { expectedSizeBytes: archive.length, supportFiles: [support] }
  const runtimes = join(tempDir(), "runtimes")
  const wrong = installer(answer, { crispasr: pinned })
  expect(String(await failureOf(ensureBinary(runtimes, "crispasr", wrong)))).toContain("checksum mismatch")
  expect(fs.readdirSync(join(runtimes, "crispasr"))).toEqual([])

  const right = installer(answer, { crispasr: { ...pinned, sha256: sha256(archive) } })
  const pkg = join(runtimes, "crispasr", sha256(archive))
  const misaki = supportPath(runtimes, "crispasr", "misaki-merged.json", right)
  expect(await run(ensureBinary(runtimes, "crispasr", right))).toBe(join(pkg, "crispasr"))
  expect(executable(join(pkg, "crispasr"))).toBe(true)
  expect(fs.existsSync(join(pkg, "libextra.dylib"))).toBe(true)
  expect(fs.existsSync(join(runtimes, "crispasr", "escape"))).toBe(false)
  expect(fs.readFileSync(misaki, "utf8")).toBe(merged)
  const receipt = JSON.parse(fs.readFileSync(join(pkg, ".managed-binaries.json"), "utf8"))
  expect(receipt.runtimes.crispasr).toBeDefined()

  const downloads = hits
  await run(ensureBinary(runtimes, "crispasr", right))
  expect(hits).toBe(downloads)
  fs.writeFileSync(misaki, "{}")
  await run(ensureBinary(runtimes, "crispasr", right))
  expect(fs.readFileSync(misaki, "utf8")).toBe(merged)
})

test("an install holds only its own runtime, and waiting for it can be ended", async () => {
  const slow = Deferred.makeUnsafe<void>()
  const options = installer(
    async (request) => {
      if (request.url.endsWith("/crispasr.tar.gz")) await run(Deferred.await(slow))
      return new Response("not found", { status: 404 })
    },
    { crispasr: {}, "tts-server": {} }
  )
  const runtimes = join(tempDir(), "runtimes")
  const installing = Effect.runFork(Effect.exit(ensureBinary(runtimes, "crispasr", options)))
  await sleep(300)
  const waited = await failureOf(ensureBinary(runtimes, "crispasr", options).pipe(Effect.timeout(300)))
  expect(waited?._tag).toBe("TimeoutError")
  const other = await failureOf(ensureBinary(runtimes, "tts-server", options).pipe(Effect.timeout(1500)))
  expect(other?._tag).not.toBe("TimeoutError")
  expect(installing.pollUnsafe()).toBeUndefined()
  Deferred.doneUnsafe(slow, Effect.void)
  await run(Fiber.await(installing))
})

test("a runtime download that stalls ends at the idle timeout", async () => {
  const stalled = () => new Response(new ReadableStream({ start: (c) => c.enqueue(Buffer.from("partial")) }))
  const options = installer(stalled, { crispasr: { expectedSizeBytes: 1 << 20 } })
  setEnv({ LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS: "150" })
  const installing = ensureBinary(tempDir(), "crispasr", options).pipe(Effect.timeout(10_000))
  expect(String(await failureOf(installing))).toContain("the server sent nothing for 150ms")
}, 20_000)

test("the misaki files are merged gold first, numeric keys in order, escapes kept", () => {
  const gold = `{"b":"gold-b","10":{"DEFAULT":"x","NOUN":null},"a":"q\\"u\\\\o\\u0001te é","2":"two"}`
  const silver = `{"a":"silver-a","c":"silver-c","1":"one","b":"silver-b"}`
  expect(merge(gold, silver)).toBe(
    `{"1":"one","2":"two","10":{"DEFAULT":"x","NOUN":null},"b":"gold-b","a":"q\\"u\\\\o\\u0001te é","c":"silver-c"}\n`
  )
})

/** An archive, and a package directory for it that has a directory called outside beside it. */
const unpacking = (content: Uint8Array) => {
  const parent = tempDir()
  const [dir, outside, archive] = [join(parent, "pkg"), join(parent, "outside"), join(parent, "archive")]
  fs.mkdirSync(dir)
  fs.mkdirSync(outside)
  fs.writeFileSync(archive, content)
  return { dir, archive, escaped: () => fs.readdirSync(outside) }
}

const extracting = (entries: ReadonlyArray<Entry>) => {
  const { dir, archive, escaped } = unpacking(tarGz(entries))
  const error = extractTarGz(archive, dir, 0)
  return { dir, archive, error, escaped: escaped() }
}

const unzipping = async (entries: Parameters<typeof zip>[0]) => {
  const { dir, archive, escaped } = unpacking(zip(entries))
  const error = await extractZip(archive, dir, 0).then(
    () => undefined,
    (e: Error) => e.message
  )
  return { dir, error, escaped: escaped() }
}

test.each(["../outside/planted", "a/../../outside/planted", "..\\outside\\planted"])(
  "an archive's file %s is not written outside its package",
  async (name) => {
    expect(extracting([{ name, body: "written outside" }]).escaped).toEqual([])
    expect((await unzipping([{ name, body: "written outside" }])).escaped).toEqual([])
  }
)

test("a zip gives its files, and none that is a link or not what it says", async () => {
  const good = await unzipping([{ name: "bin/tool", body: "the tool" }])
  expect(good.error).toBeUndefined()
  expect(fs.readFileSync(join(good.dir, "bin/tool"), "utf8")).toBe("the tool")
  expect((await unzipping([{ name: "lib", link: "../outside" }])).error).toContain("is a link")
  expect((await unzipping([{ name: "tool", body: "altered", crc: 1 }])).error).toContain("checksum error")
})

describe("links in an archive", () => {
  test("a package may hold its own", () => {
    const { dir, error } = extracting([
      { name: "Versions/A/", dir: true },
      { name: "Versions/A/lib", body: "the library" },
      { name: "Versions/Current", link: "A" },
      { name: "lib", link: "Versions/Current/lib" },
      { name: "bin/tool", link: "../lib" },
      { name: "nowhere", link: "not-in-this-package" }
    ])
    expect(error).toBeUndefined()
    for (const name of ["lib", "bin/tool"]) expect(fs.readFileSync(join(dir, name), "utf8")).toBe("the library")
  })

  const linkUp: ReadonlyArray<Entry> = [
    { name: "top/", dir: true },
    { name: "x/y/", dir: true },
    { name: "x/y/up", link: "../../top" }
  ]
  const outOfUp = { name: "x/y/up/q", link: "../../outside" }

  test.each<[string, ReadonlyArray<Entry>]>([
    ["a file through two links", [outOfUp, { name: "x/y/up/q/planted", body: "written outside" }]],
    ["a link made through a link", [outOfUp]],
    ["a directory made through a link", [{ name: "x/y/up/new/", dir: true }]],
    ["a file through one link", [{ name: "x/y/up/planted", body: "beside the link's real target" }]],
    ["a target that goes through a link", [{ name: "esc", link: "x/y/up/../../outside" }]],
    ["the package itself", [{ name: "root", link: "x/y/up/.." }]],
    ["an absolute target", [{ name: "esc", link: "/etc" }]],
    ["the parent", [{ name: "esc", link: ".." }]],
    ["a sibling of the package", [{ name: "esc", link: "../outside" }]],
    ["a climb hidden in the middle", [{ name: "esc", link: "a/../../outside" }]],
    ["a loop", ["ab", "ba"].map(([name, link]) => ({ name: name!, link: link! }))]
  ])("are refused: %s", (_, entries) => {
    const { error, escaped } = extracting([...linkUp, ...entries])
    expect(error).toBeDefined()
    expect(escaped).toEqual([])
  })

  test("cannot be passed by spelling their names in another case", () => {
    const upper = [
      { name: "X/Y/UP/q", link: "../../outside" },
      { name: "X/Y/UP/Q/planted", body: "written outside" }
    ]
    expect(extracting([...linkUp, ...upper]).escaped).toEqual([])
  })

  test("are judged from where the package really is", () => {
    const parent = tempDir()
    fs.mkdirSync(join(parent, "real", "pkg"), { recursive: true })
    fs.symlinkSync("real", join(parent, "named"))
    const { archive } = extracting([
      { name: "lib", body: "the library" },
      { name: "alias", link: "lib" }
    ])
    expect(extractTarGz(archive, join(parent, "named", "pkg"), 0)).toBeUndefined()
  })
})
