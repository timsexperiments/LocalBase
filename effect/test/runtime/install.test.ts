// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * internal/runtime runtime_install_test.go, install_lock_test.go, tar_links_test.go, misaki_test.go
 * ffmpeg_test.go and stall_test.go.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { ConfigProvider, Effect, Exit, Fiber } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as zlib from "node:zlib"
import { ensureBinary, executable, GO_MANIFEST, mergeMisaki, supportPath } from "../../src/runtime/binaries.ts"
import { extractTarGz } from "../../src/runtime/archive.ts"
import { fileExists } from "../../src/runtime/files.ts"
import { ARCH } from "../../src/runtime/target.ts"
import { REPO } from "../fixture.ts"

// The test servers are local: no proxy may stand between. Bun keeps a proxy another test file set and
// cleared, so 127.0.0.1 is named in NO_PROXY while these tests run.
const savedNoProxy = process.env.NO_PROXY
for (const n of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"])
  delete process.env[n]
process.env.NO_PROXY = "127.0.0.1"
afterAll(() => {
  if (savedNoProxy === undefined) delete process.env.NO_PROXY
  else process.env.NO_PROXY = savedNoProxy
})

const dirs: Array<string> = []
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))
const tempDir = () => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-runtime-")))
  dirs.push(d)
  return d
}

const hexSum = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex")

interface TarEntry {
  readonly name: string
  readonly link?: string
  readonly body?: string
  readonly dir?: boolean
}

const octal = (n: number, width: number) => n.toString(8).padStart(width - 1, "0") + "\0"

/** A ustar .tar.gz of the entries, as Go's archive/tar writes them. */
const tarGz = (entries: ReadonlyArray<TarEntry>): Uint8Array => {
  const blocks: Array<Uint8Array> = []
  for (const e of entries) {
    const h = new Uint8Array(512)
    const put = (s: string, at: number) => h.set(new TextEncoder().encode(s), at)
    const body = new TextEncoder().encode(e.body ?? "")
    const type = e.dir === true ? "5" : e.link !== undefined ? "2" : "0"
    put(e.name, 0)
    put(octal(0o755, 8), 100)
    put(octal(0, 8), 108)
    put(octal(0, 8), 116)
    put(octal(type === "0" ? body.length : 0, 12), 124)
    put(octal(0, 12), 136)
    put("        ", 148)
    put(type, 156)
    if (e.link !== undefined) put(e.link, 157)
    put("ustar\x0000", 257)
    let sum = 0
    for (const c of h) sum += c
    put(octal(sum, 7) + " ", 148)
    blocks.push(h)
    if (type === "0") {
      const padded = new Uint8Array(Math.ceil(body.length / 512) * 512)
      padded.set(body)
      blocks.push(padded)
    }
  }
  blocks.push(new Uint8Array(1024))
  return zlib.gzipSync(Buffer.concat(blocks))
}

const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(e)
const runExit = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(Effect.exit(e))

describe("TestEnsureBinaryInstallsPinnedRelease", () => {
  test("installs, verifies, reuses and repairs", async () => {
    const archive = tarGz([
      { name: "pkg/crispasr", body: "#!/bin/sh\n" },
      { name: "pkg/libextra.dylib", body: "lib" },
      { name: "../escape", body: "x" }
    ])
    const gold = `{"b":"gold","10":"x","a":["g"]}`
    const silver = `{"a":"silver","c":"s","2":1.50}`
    const dir = tempDir()
    fs.writeFileSync(join(dir, "gold.json"), gold)
    fs.writeFileSync(join(dir, "silver.json"), silver)
    const merged = mergeMisaki(join(dir, "gold.json"), join(dir, "silver.json"))
    expect(merged).toBe(`{"2":1.5,"10":"x","b":"gold","a":["g"],"c":"s"}\n`)
    const served: Record<string, Uint8Array | string> = {
      "/a.tar.gz": archive,
      "/gold.json": gold,
      "/silver.json": silver
    }
    let hits = 0
    const srv = Bun.serve({
      port: 0,
      fetch: (r) => {
        hits++
        const b = served[new URL(r.url).pathname]
        return b === undefined ? new Response("not found", { status: 404 }) : new Response(b)
      }
    })
    try {
      const fetchURL = (u: string) => `http://127.0.0.1:${srv.port}${u.slice(u.lastIndexOf("/"))}`
      const manifest = (archiveSHA: string) =>
        JSON.stringify({
          targets: [
            {
              platform: process.platform,
              architecture: ARCH,
              runtimes: {
                crispasr: {
                  tag: "v0",
                  assetName: "a.tar.gz",
                  url: "https://example.invalid/a.tar.gz",
                  expectedSizeBytes: archive.length,
                  sha256: archiveSHA,
                  format: "tar.gz",
                  stripComponents: 1,
                  supportFiles: [
                    {
                      filename: "misaki-merged.json",
                      sha256: hexSum(merged as string),
                      derivation: "misaki-gold-first-union",
                      sources: [
                        {
                          url: "https://example.invalid/gold.json",
                          expectedSizeBytes: gold.length,
                          sha256: hexSum(gold)
                        },
                        {
                          url: "https://example.invalid/silver.json",
                          expectedSizeBytes: silver.length,
                          sha256: hexSum(silver)
                        }
                      ]
                    }
                  ]
                }
              }
            }
          ]
        })
      // The real pins win where the TS manifest has the family; crispasr is the Go build's alone.
      const runtimes = join(tempDir(), "runtimes")
      const bad = await runExit(ensureBinary(runtimes, "crispasr", { fetchURL, manifest: manifest("0".repeat(64)) }))
      expect(Exit.isFailure(bad)).toBe(true)
      expect(String(Exit.isFailure(bad) ? bad.cause : "")).toContain("checksum mismatch")
      expect(fs.readdirSync(join(runtimes, "crispasr"))).toEqual([])

      const o = { fetchURL, manifest: manifest(hexSum(archive)) }
      const bin = await run(ensureBinary(runtimes, "crispasr", o))
      const pkg = join(runtimes, "crispasr", hexSum(archive))
      expect(bin).toBe(join(pkg, "crispasr"))
      expect(executable(bin)).toBe(true)
      expect(fileExists(join(pkg, "libextra.dylib"))).toBe(true)
      expect(fileExists(join(runtimes, "crispasr", "escape"))).toBe(false)
      expect(fs.readFileSync(supportPath(runtimes, "crispasr", "misaki-merged.json", o), "utf8")).toBe(merged as string)
      const receipt = JSON.parse(fs.readFileSync(join(pkg, ".managed-binaries.json"), "utf8"))
      expect(receipt.runtimes.crispasr).toBeDefined()

      const n = hits
      await run(ensureBinary(runtimes, "crispasr", o))
      expect(hits).toBe(n)
      fs.writeFileSync(join(pkg, "misaki-merged.json"), "{}")
      await run(ensureBinary(runtimes, "crispasr", o))
      expect(hits).toBeGreaterThan(n)
      expect(fs.readFileSync(join(pkg, "misaki-merged.json"), "utf8")).toBe(merged as string)
    } finally {
      srv.stop(true)
    }
  })
})

test("TestAnInstallHoldsOnlyItsFamilyAndWaitingCanBeEnded", async () => {
  let releaseSlow: () => void = () => {}
  const slowGate = new Promise<void>((r) => (releaseSlow = r))
  const srv = Bun.serve({
    port: 0,
    fetch: async (r) => {
      if (r.url.endsWith("/slow.tar.gz")) {
        await Promise.race([slowGate, new Promise((res) => r.signal.addEventListener("abort", res))])
        return new Response("")
      }
      return new Response("not found", { status: 404 })
    }
  })
  try {
    const artifact = (asset: string) => ({
      tag: "v0",
      assetName: asset,
      url: `https://example.invalid/${asset}`,
      expectedSizeBytes: 10,
      sha256: "0".repeat(64),
      format: "tar.gz",
      stripComponents: 1
    })
    const o = {
      fetchURL: (u: string) => `http://127.0.0.1:${srv.port}${u.slice(u.lastIndexOf("/"))}`,
      manifest: JSON.stringify({
        targets: [
          {
            platform: process.platform,
            architecture: ARCH,
            runtimes: { crispasr: artifact("slow.tar.gz"), "tts-server": artifact("other.tar.gz") }
          }
        ]
      })
    }
    const runtimes = join(tempDir(), "runtimes")
    const first = Effect.runFork(ensureBinary(runtimes, "crispasr", o))
    await Bun.sleep(300)
    let began = Date.now()
    const waited = await runExit(Effect.timeout(ensureBinary(runtimes, "crispasr", o), 300))
    expect(Exit.isFailure(waited)).toBe(true)
    expect(Date.now() - began).toBeLessThan(1500)
    began = Date.now()
    // tts-server is in the TS manifest on most platforms; the point is that it doesn't wait for crispasr.
    await runExit(Effect.timeout(ensureBinary(runtimes, "tts-server", o), 1500))
    expect(Date.now() - began).toBeLessThan(1600)
    expect(first.pollUnsafe()).toBeUndefined()
    releaseSlow()
    await Effect.runPromise(Fiber.await(first))
  } finally {
    srv.stop(true)
  }
})

test("TestMergeMisaki", () => {
  const dir = tempDir()
  fs.writeFileSync(
    join(dir, "g.json"),
    `{"b":"gold-b","10":{"DEFAULT":"x","NOUN":null},"a":"q\\"u\\\\o\\u0001te é","2":"two"}`
  )
  fs.writeFileSync(join(dir, "s.json"), `{"a":"silver-a","c":"silver-c","1":"one","b":"silver-b"}`)
  expect(mergeMisaki(join(dir, "g.json"), join(dir, "s.json"))).toBe(
    `{"1":"one","2":"two","10":{"DEFAULT":"x","NOUN":null},"b":"gold-b","a":"q\\"u\\\\o\\u0001te é","c":"silver-c"}\n`
  )
})

test("TestFFmpegPinsMatchTheManifest", () => {
  const golden = JSON.parse(
    fs.readFileSync(join(REPO, "internal/runtime/testdata/ffmpeg-pins.json"), "utf8")
  ) as Array<{
    platform: string
    architecture: string
    ffmpeg: unknown
  }>
  expect(golden.length).toBe(4)
  for (const g of golden) {
    const t = GO_MANIFEST.targets.find((x) => x.platform === g.platform && x.architecture === g.architecture)
    expect(t).toBeDefined()
    expect(t!.runtimes["ffmpeg"] as unknown).toEqual(g.ffmpeg)
  }
})

/** Unpacks entries into a package directory that has a directory called outside beside it. */
const extracting = (entries: ReadonlyArray<TarEntry>) => {
  const parent = tempDir()
  const dir = join(parent, "pkg")
  const outside = join(parent, "outside")
  fs.mkdirSync(dir)
  fs.mkdirSync(outside)
  const archive = join(parent, "a.tar.gz")
  fs.writeFileSync(archive, tarGz(entries))
  return { dir, outside, err: extractTarGz(archive, dir, 0) }
}

describe("tar links", () => {
  test("TestAPackageMayHoldItsOwnLinks", () => {
    const { dir, err } = extracting([
      { name: "Versions/A/", dir: true },
      { name: "Versions/A/lib", body: "the library" },
      { name: "Versions/Current", link: "A" },
      { name: "lib", link: "Versions/Current/lib" },
      { name: "bin/tool", link: "../lib" },
      { name: "nowhere", link: "not-in-this-package" }
    ])
    expect(err).toBeUndefined()
    for (const name of ["lib", "bin/tool"]) expect(fs.readFileSync(join(dir, name), "utf8")).toBe("the library")
  })

  const first: ReadonlyArray<TarEntry> = [
    { name: "top/", dir: true },
    { name: "x/y/", dir: true },
    { name: "x/y/up", link: "../../top" }
  ]
  const cases: ReadonlyArray<readonly [string, ReadonlyArray<TarEntry>]> = [
    [
      "a file written through two links",
      [
        { name: "x/y/up/q", link: "../../outside" },
        { name: "x/y/up/q/planted", body: "written outside" }
      ]
    ],
    ["a link made through a link", [{ name: "x/y/up/q", link: "../../outside" }]],
    ["a directory made through a link", [{ name: "x/y/up/new/", dir: true }]],
    ["a file written through one link", [{ name: "x/y/up/planted", body: "written beside the link's real target" }]],
    ["a link whose target goes through a link", [{ name: "esc", link: "x/y/up/../../outside" }]]
  ]
  for (const [name, entries] of cases) {
    test(`TestALinkCannotCarryAnEntryOutOfThePackage/${name}`, () => {
      const { outside, err } = extracting([...first, ...entries])
      expect(err).toBeDefined()
      expect(fs.readdirSync(outside)).toEqual([])
    })
  }

  test("TestLinksAreJudgedFromWhereThePackageReallyIs", () => {
    const parent = tempDir()
    fs.mkdirSync(join(parent, "real", "pkg"), { recursive: true })
    fs.symlinkSync("real", join(parent, "named"))
    const archive = join(parent, "a.tar.gz")
    fs.writeFileSync(
      archive,
      tarGz([
        { name: "lib", body: "the library" },
        { name: "alias", link: "lib" }
      ])
    )
    expect(extractTarGz(archive, join(parent, "named", "pkg"), 0)).toBeUndefined()
  })

  test("TestACaseVariantCannotGoThroughALink", () => {
    const { outside } = extracting([
      ...first,
      { name: "X/Y/UP/q", link: "../../outside" },
      { name: "X/Y/UP/Q/planted", body: "written outside" }
    ])
    expect(fs.readdirSync(outside)).toEqual([])
  })

  test("TestALinkToThePackageItselfIsRefused", () => {
    expect(extracting([...first, { name: "root", link: "x/y/up/.." }]).err).toBeDefined()
  })

  test("TestLinksThatPlainlyLeaveAreRefused", () => {
    for (const link of ["/etc", "..", "../outside", "a/../../outside"]) {
      expect(extracting([{ name: "esc", link }]).err).toBeDefined()
    }
  })

  test("TestALoopOfLinksIsRefused", () => {
    const { err } = extracting([
      { name: "a", link: "b" },
      { name: "b", link: "a" }
    ])
    expect(err?.message).toContain("a")
  })
})

// stall_test.go TestRuntimeDownloadStallEnds: a runtime download that stalls after some bytes ends
// under LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS (fetchVerified, reached through ensureBinary).
test("TestRuntimeDownloadStallEnds", async () => {
  let release = () => {}
  const released = new Promise<void>((r) => (release = r))
  const srv = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(
        new ReadableStream({
          async start(c) {
            c.enqueue(new TextEncoder().encode("partial"))
            await released
            c.close()
          }
        })
      )
  })
  try {
    const manifest = JSON.stringify({
      targets: [
        {
          platform: process.platform,
          architecture: ARCH,
          runtimes: {
            crispasr: {
              tag: "v0",
              assetName: "a.tar.gz",
              url: "https://example.invalid/a.tar.gz",
              expectedSizeBytes: 1 << 20,
              sha256: "0".repeat(64),
              format: "tar.gz",
              stripComponents: 1
            }
          }
        }
      ]
    })
    const fetchURL = (u: string) => `http://127.0.0.1:${srv.port}${u.slice(u.lastIndexOf("/"))}`
    const exit = await Promise.race([
      runExit(
        ensureBinary(tempDir(), "crispasr", { manifest, fetchURL }).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { ...process.env, LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS: "150" } })
            )
          )
        )
      ),
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 10_000))
    ])
    expect(exit).not.toBe("timeout")
    expect(exit !== "timeout" && Exit.isFailure(exit)).toBe(true)
    expect(exit !== "timeout" && Exit.isFailure(exit) ? String(exit.cause) : "").toContain(
      "the server sent nothing for 150ms"
    )
  } finally {
    release()
    srv.stop(true)
  }
}, 20_000)
