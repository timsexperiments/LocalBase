// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/upgrade/upgrade_test.go, testkey_off_test.go and testkey_on_test.go. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { builtWithTestKey, extraKeys, extraKeysOf } from "../../src/upgrade/testkey.ts"
import * as U from "../../src/upgrade/upgrade.ts"
import {
  failure,
  fakeBinary,
  LINUX_ARCHIVE,
  LINUX_BINARY,
  newKey,
  newRelease,
  run,
  serve,
  serveWith,
  sha256,
  targz,
  tempDir,
  zipped,
  type KeyPair
} from "./helpers.ts"

const enc = new TextEncoder()
const runScript = U.runVersion

const prepare = (url: string, keys: ReadonlyArray<U.Key>, tag: string, dir = tempDir(), maxBinary?: number) =>
  U.prepare(
    { api: "", files: url },
    {
      tag,
      goos: "linux",
      goarch: "amd64",
      dir,
      keys,
      run: runScript,
      ...(maxBinary !== undefined ? { maxBinary } : {})
    }
  )

// ---- signatures

test("signature gate", async () => {
  expect(U.ready(U.RELEASE_KEYS)).toBe(true)
  expect(U.ready([])).toBe(false)
  const k = newKey("k1")
  const { url, asked } = serve("v1.2.3", newRelease(k, "1.2.3"))
  const err = await failure(prepare(url, [], "v1.2.3"))
  expect(err).toBeInstanceOf(U.GateError)
  expect(err.message).toContain("signature verification required")
  expect(asked).toEqual([])
})

test("key list", () => {
  const [a, b, c] = [newKey("a"), newKey("b"), newKey("c")]
  const body = enc.encode("the checksums\n")
  const revokedA = { ...a.listed, revoked: true }
  const cases: Record<string, [ReadonlyArray<U.Key>, string, string]> = {
    "a listed key": [[a.listed], a.sign(body), "a"],
    "either of two": [[a.listed, b.listed], b.sign(body), "b"],
    "two signatures, one known": [[b.listed], a.sign(body) + b.sign(body), "b"],
    "revoked, though the signature is valid": [[revokedA], a.sign(body), ""],
    "revoked and a good one": [[revokedA, b.listed], a.sign(body) + b.sign(body), "b"],
    "an unknown key id": [[a.listed], c.sign(body), ""],
    "a listed id, signed by another": [[a.listed], "a " + U.fields(c.sign(body))[1] + "\n", ""],
    "no signature": [[a.listed], "", ""],
    garbage: [[a.listed], "not a signature\n", ""],
    "bad base64": [[a.listed], "a !!!\n", ""]
  }
  for (const [name, [keys, sig, used]] of Object.entries(cases)) {
    const r = U.verifySignature(body, enc.encode(sig), keys)
    expect([name, r instanceof U.UpgradeError ? "" : r]).toEqual([name, used])
  }
  const changed = U.verifySignature(enc.encode("the checksums\nx"), enc.encode(a.sign(body)), [a.listed])
  expect(changed).toBeInstanceOf(U.UpgradeError)
})

// A release key must be well formed, or the binary is wrong at build time.
test("listed keys are well formed", () => {
  const seen = new Set<string>()
  for (const k of U.RELEASE_KEYS) {
    expect(U.decodeBase64(k.public)?.length).toBe(32)
    expect(k.id).not.toBe("")
    expect(seen.has(k.id)).toBe(false)
    seen.add(k.id)
  }
})

// The signature comes before anything in checksums.txt is trusted.
test("signature before checksums", async () => {
  const k = newKey("k1")
  const r = newRelease(k, "1.2.3")
  // A file that would parse, and points at a tampered archive, with no valid signature.
  const bad = targz({ name: "./" + LINUX_BINARY, body: fakeBinary("6.6.6"), mode: 0o755 })
  r.set(LINUX_ARCHIVE, bad)
  r.set("checksums.txt", enc.encode(`${sha256(bad)}  ${LINUX_ARCHIVE}\n`))
  const { url, asked } = serve("v1.2.3", r)
  const err = await failure(prepare(url, [k.listed], "v1.2.3"))
  expect(err.message).toContain("signature")
  expect(asked).not.toContain(`/v1.2.3/${LINUX_ARCHIVE}`)
})

test("parse checksums", () => {
  const good = "a".repeat(64)
  expect(U.findChecksum(enc.encode(`${good}  one.tar.gz\n${"b".repeat(64)} *two.zip\n`), "two.zip")).toBe(
    "b".repeat(64)
  )
  for (const bad of ["", `${good}  other\n`, "short  one.tar.gz\n", "z".repeat(64) + "  one.tar.gz\n"]) {
    expect(U.findChecksum(enc.encode(bad), "one.tar.gz")).toBeInstanceOf(U.UpgradeError)
  }
})

// ---- preparing

test("prepare", async () => {
  const k = newKey("k1")
  const { url } = serve("v1.2.3", newRelease(k, "1.2.3"))
  const c = await run(prepare(url, [k.listed], "v1.2.3"))
  expect([c.version, c.keyId]).toEqual(["1.2.3", "k1"])
  expect(c.sha256).toMatch(/^[0-9a-f]{64}$/)
  expect(fs.statSync(c.path).mode & 0o777).toBe(0o755)
  expect(fs.statSync(dirname(c.path)).mode & 0o777).toBe(0o700)
  expect(fs.readdirSync(c.dir)).toEqual(["local-base.new"])
})

describe("prepare refuses", () => {
  const k = newKey("k1")
  const other = newKey("other")
  const resign = (r: Map<string, Uint8Array>, arch: Uint8Array) => {
    r.set(LINUX_ARCHIVE, arch)
    r.set("checksums.txt", enc.encode(`${sha256(arch)}  ${LINUX_ARCHIVE}\n`))
    r.set("checksums.txt.sig", enc.encode(k.sign(r.get("checksums.txt")!)))
  }
  const cases: Record<string, [(r: Map<string, Uint8Array>) => void, string]> = {
    "a wrong hash": [(r) => r.set(LINUX_ARCHIVE, new Uint8Array([...r.get(LINUX_ARCHIVE)!, 0])), "checksum"],
    "no signature": [(r) => r.delete("checksums.txt.sig"), "signature"],
    "another key's signature": [
      (r) => r.set("checksums.txt.sig", enc.encode(other.sign(r.get("checksums.txt")!))),
      "signature"
    ],
    "no checksum for this platform": [
      (r) => {
        r.set("checksums.txt", enc.encode("a".repeat(64) + "  other.tar.gz\n"))
        r.set("checksums.txt.sig", enc.encode(k.sign(r.get("checksums.txt")!)))
      },
      "checksum"
    ],
    "the wrong version inside": [
      (r) => resign(r, targz({ name: "./" + LINUX_BINARY, body: fakeBinary("9.9.9") })),
      "reports"
    ],
    "no binary inside": [(r) => resign(r, targz()), "does not hold"],
    "a symlink as the binary": [
      (r) => resign(r, targz({ name: "./" + LINUX_BINARY, type: "2", linkname: "/bin/sh", mode: 0o755 })),
      "regular"
    ],
    "a path trying to escape": [
      (r) => resign(r, targz({ name: "../../" + LINUX_BINARY, body: enc.encode("x\n"), mode: 0o755 })),
      "does not hold"
    ]
  }
  for (const [name, [change, want]] of Object.entries(cases)) {
    test(name, async () => {
      const r = newRelease(k, "1.2.3")
      change(r)
      const { url } = serve("v1.2.3", r)
      const dir = tempDir()
      const err = await failure(prepare(url, [k.listed], "v1.2.3", dir))
      expect(err.message).toContain(want)
      // It leaves nothing behind.
      expect(fs.readdirSync(dir)).toEqual([])
    })
  }
})

test("prepare refuses an oversized binary", async () => {
  const k = newKey("k1")
  const body = targz({ name: "./" + LINUX_BINARY, body: new Uint8Array(2048).fill(0x78), mode: 0o755 })
  const checks = enc.encode(`${sha256(body)}  ${LINUX_ARCHIVE}\n`)
  const { url } = serve(
    "v1.2.3",
    new Map([
      [LINUX_ARCHIVE, body],
      ["checksums.txt", checks],
      ["checksums.txt.sig", enc.encode(k.sign(checks))]
    ])
  )
  const dir = tempDir()
  const err = await failure(prepare(url, [k.listed], "v1.2.3", dir, 1024))
  expect(err.message).toContain("limit")
  expect(fs.readdirSync(dir)).toEqual([])
})

test("prepare a zip", async () => {
  const k = newKey("k1")
  const binary = U.assetBinary("darwin", "arm64")
  const archive = U.assetArchive("darwin", "arm64")
  expect(archive.endsWith(".zip")).toBe(true) // macOS archives are zip
  const body = zipped(binary, fakeBinary("1.2.3"))
  const checks = enc.encode(`${sha256(body)}  ${archive}\n`)
  const { url } = serve(
    "v1.2.3",
    new Map([
      [archive, body],
      ["checksums.txt", checks],
      ["checksums.txt.sig", enc.encode(k.sign(checks))]
    ])
  )
  const c = await run(
    U.prepare(
      { api: "", files: url },
      { tag: "v1.2.3", goos: "darwin", goarch: "arm64", dir: tempDir(), keys: [k.listed], run: runScript }
    )
  )
  expect(c.version).toBe("1.2.3")
})

test("download limits and redirects", async () => {
  const big = serveWith(() => new Response(new Uint8Array(2048)))
  const err = await failure(U.fetchBytes({ api: "", files: big }, big + "/x", 1024))
  expect(err.message).toContain("limit")
  // A public address must be HTTPS. Plain HTTP is for loopback, for tests, only.
  const allowed: Record<string, boolean> = {
    "https://github.com/x": true,
    "http://127.0.0.1:9/x": true,
    "http://localhost:9/x": true,
    "http://[::1]:9/x": true,
    "http://github.com/x": false,
    "http://192.168.1.5/x": false,
    "ftp://github.com/x": false,
    "https:///x": false,
    "": false,
    // Go's url.Parse refuses these; WHATWG's URL would fetch evil.com, or read 127.1 as loopback.
    "http://evil.com\\@127.0.0.1/x": false,
    "http://evil.com\\@localhost/x": false,
    "https://good.example\\@evil.com/x": false,
    "http://127.0.0.1\\evil.com/x": false,
    "http://u p@127.0.0.1/x": false,
    "http://loc\talhost/x": false,
    "http://127.1/x": false,
    "http://%6cocalhost/x": false,
    "http://localhost./x": false,
    "http://u:p@127.0.0.1/x": true,
    "http://a@b@127.0.0.1/x": true,
    "HTTP://LOCALHOST:9/x": true,
    "http://[::ffff:127.0.0.1]/x": true
  }
  for (const [raw, ok] of Object.entries(allowed)) expect([raw, U.allowedURL(raw)]).toEqual([raw, ok])
  // A redirect to plain HTTP elsewhere is refused.
  const redirect = serveWith(() => Response.redirect("http://downgrade.example/file", 302))
  const refused = await failure(U.fetchBytes({ api: "", files: redirect }, redirect + "/x", 1024))
  expect(refused.message).toContain("refused a redirect to http://downgrade.example")
  // At most four redirects are followed.
  let hops = 0
  const loop = serveWith((req) => {
    hops++
    return Response.redirect(new URL("/again", req.url).href, 302)
  })
  const tooMany = await failure(U.fetchBytes({ api: "", files: loop }, loop + "/x", 1024))
  expect(tooMany.message).toContain("too many redirects")
  expect(hops).toBe(5)
})

// ---- the check

test("the update check sends nothing", async () => {
  let got: { method: string; url: string; headers: Array<[string, string]> } | undefined
  const url = serveWith((req) => {
    got = { method: req.method, url: req.url, headers: [...req.headers.entries()] }
    return Response.json({ tag_name: "v1.2.3", html_url: "https://example.test/v1.2.3" })
  })
  await run(U.latest({ api: url + "/latest", files: "" }, ""))
  const u = new URL(got!.url)
  expect([got!.method, u.pathname, u.search]).toEqual(["GET", "/latest", ""])
  // Host and Connection are the transport's; nothing else but Accept and User-Agent is sent.
  const headers = got!.headers.filter(([n]) => n !== "host" && n !== "connection").sort()
  expect(headers).toEqual([
    ["accept", "application/vnd.github+json"],
    ["user-agent", "local-base"]
  ])
})

test("default check URL", () => {
  expect(U.DEFAULT_API).toBe("https://api.github.com/repos/timsexperiments/LocalBase/releases/latest")
})

test("the update check compares", () => {
  const cases: ReadonlyArray<[string, string, boolean, boolean]> = [
    ["0.2.0", "v0.3.0", true, true],
    ["0.2.0", "v0.2.1", true, true],
    ["0.2.0", "v1.0.0", true, true],
    ["0.10.0", "v0.9.0", false, true],
    ["0.2.0", "v0.2.0", false, true],
    ["0.3.0", "v0.2.0", false, true],
    ["0.2.0", "kokoro-v0.0.2", false, false], // a runtime package's tag
    ["0.2.0", "v1.2", false, false],
    ["0.2.0", "v1.2.3-rc1", false, false],
    ["0.2.0", "", false, false],
    ["dev", "v1.0.0", false, false]
  ]
  for (const [current, tag, newer, known] of cases) {
    expect([current, tag, U.compare(current, tag)]).toEqual([current, tag, { newer, known }])
  }
})

test("latest answers", async () => {
  let status = 200
  let body = `{"tag_name":"v1.2.3","html_url":"https://example.test/r"}`
  const headers: Record<string, string> = { ETag: `"abc"` }
  let sentETag: string | null = null
  const url = serveWith((req) => {
    sentETag = req.headers.get("if-none-match")
    return new Response(status === 304 ? null : body, { status, headers })
  })
  const s: U.Source = { api: url, files: "" }
  const got = await run(U.latest(s, ""))
  expect(got).toEqual({ tag: "v1.2.3", url: "https://example.test/r", etag: `"abc"`, notModified: false })
  expect(sentETag).toBeNull()
  status = 304
  body = ""
  const unchanged = await run(U.latest(s, `"abc"`))
  expect(unchanged.notModified).toBe(true)
  expect(String(sentETag)).toBe(`"abc"`)
  // A rate limit says when it resets, and is a plain error.
  status = 403
  body = `{"message":"API rate limit exceeded"}`
  const reset = Math.floor(Date.now() / 1000) + 3600
  headers["X-RateLimit-Remaining"] = "0"
  headers["X-RateLimit-Reset"] = String(reset)
  const limited = await failure(U.latest(s, ""))
  expect(limited).toBeInstanceOf(U.RateLimited)
  expect(limited instanceof U.RateLimited && limited.reset?.getTime()).toBe(reset * 1000)
  expect(limited.message).toStartWith("GitHub's rate limit was reached. It resets at ")
  status = 429
  body = ""
  expect(await failure(U.latest(s, ""))).toBeInstanceOf(U.RateLimited)
  delete headers["X-RateLimit-Remaining"]
  delete headers["X-RateLimit-Reset"]
  status = 500
  body = "boom"
  const boom = await failure(U.latest(s, ""))
  expect(boom).toBeInstanceOf(U.UpgradeError)
  expect(boom.message).toBe("GitHub answered HTTP 500")
  status = 200
  body = "not json"
  expect((await failure(U.latest(s, ""))).message).toBe("GitHub's answer could not be read")
  // Only the first value is read, as Go's Decoder reads it.
  body = `{"tag_name":"v2.0.0"} trailing`
  expect((await run(U.latest(s, ""))).tag).toBe("v2.0.0")
  // Nothing but HTTPS or this computer.
  expect((await failure(U.latest({ api: "http://example.com/x", files: "" }, ""))).message).toContain("must be HTTPS")
})

// ---- applying

class Script {
  calls: Array<string> = []
  failStop: Error | undefined
  failStart: Error | undefined
  failSmoke: Error | undefined
  startFailures = 0
  ops(previous = false): U.Ops {
    const op = (name: string, err: () => Error | undefined) =>
      Effect.suspend(() => {
        this.calls.push(name)
        const e = err()
        return e === undefined ? Effect.void : Effect.fail(e)
      })
    return {
      stop: op("stop", () => this.failStop),
      start: op("start", () => {
        if (this.startFailures > 0) {
          this.startFailures--
          return this.failStart
        }
        return undefined
      }),
      smoke: op("smoke", () => this.failSmoke),
      ...(previous ? { onPrevious: op("previous", () => undefined) } : {})
    }
  }
}

const installed = (content: string): string => {
  const binary = join(tempDir(), "local-base")
  fs.writeFileSync(binary, content, { mode: 0o755 })
  return binary
}

const candidateFor = (binary: string, content: string): U.Candidate => {
  const dir = fs.mkdtempSync(join(dirname(binary), ".local-base-upgrade-"))
  const path = join(dir, "new")
  fs.writeFileSync(path, content, { mode: 0o755 })
  return { path, dir, version: "1.2.3", sha256: sha256(enc.encode(content)), keyId: "" }
}

const read = (p: string) => fs.readFileSync(p, "utf8")

test("apply swap order", async () => {
  const binary = installed("old")
  const before = fs.statSync(binary)
  const s = new Script()
  const c = candidateFor(binary, "new")
  await run(U.apply(c, binary, s.ops()))
  expect(s.calls).toEqual(["stop", "start", "smoke"])
  expect([read(binary), read(binary + U.PREVIOUS_SUFFIX)]).toEqual(["new", "old"])
  // Never written in place: the path is a new inode, and the old inode is the previous binary.
  expect(fs.statSync(binary).ino).not.toBe(before.ino)
  expect(fs.statSync(binary + U.PREVIOUS_SUFFIX).ino).toBe(before.ino)
  expect(fs.existsSync(c.dir)).toBe(false)
})

test("apply: a failed stop", async () => {
  const binary = installed("old")
  const s = new Script()
  s.failStop = new Error("a backend survived")
  const err = await failure(U.apply(candidateFor(binary, "new"), binary, s.ops()))
  expect(err.message).toContain("survived")
  expect(read(binary)).toBe("old")
  expect(fs.existsSync(binary + U.PREVIOUS_SUFFIX)).toBe(false)
  expect(s.calls).toEqual(["stop", "start"])
})

test("apply rolls back on a failed start", async () => {
  const binary = installed("old")
  const s = new Script()
  s.failStart = new Error("not ready")
  s.startFailures = 1
  const err = await failure(U.apply(candidateFor(binary, "new"), binary, s.ops()))
  expect(err.message).toContain("not ready")
  expect(err instanceof U.ApplyError && err.rolledBack).toBe(true)
  expect(read(binary)).toBe("old")
  expect(s.calls).toEqual(["stop", "start", "start"])
})

test("apply: a rollback that also fails to start", async () => {
  const binary = installed("old")
  const s = new Script()
  s.failStart = new Error("not ready")
  s.startFailures = 2
  const err = await failure(U.apply(candidateFor(binary, "new"), binary, s.ops()))
  expect(err instanceof U.ApplyError && err.rolledBack).toBe(true)
  expect(err.message).toContain("did not come back")
  expect(read(binary)).toBe("old")
})

test("apply: a smoke failure keeps the new version", async () => {
  const binary = installed("old")
  const s = new Script()
  s.failSmoke = new Error("no model installed")
  const err = await failure(U.apply(candidateFor(binary, "new"), binary, s.ops()))
  expect(err).toBeInstanceOf(U.SmokeFailed)
  expect(read(binary)).toBe("new")
})

// Changed between verifying and swapping: the checksum is checked again at the last moment.
test("apply refuses a changed candidate", async () => {
  const binary = installed("old")
  const c = candidateFor(binary, "new")
  fs.writeFileSync(c.path, "tampered")
  const s = new Script()
  const err = await failure(U.apply(c, binary, s.ops()))
  expect(err.message).toContain("changed")
  expect(read(binary)).toBe("old")
  expect(s.calls).toEqual(["stop", "start"])
})

test("rollback", async () => {
  let binary = installed("old")
  await run(U.apply(candidateFor(binary, "new"), binary, new Script().ops()))
  let s = new Script()
  await run(U.rollback(binary, s.ops()))
  expect([read(binary), read(binary + U.PREVIOUS_SUFFIX)]).toEqual(["old", "new"])
  expect(s.calls).toEqual(["stop", "start", "smoke"])
  // It can be undone the same way.
  await run(U.rollback(binary, new Script().ops()))
  expect(read(binary)).toBe("new")
  const none = installed("only")
  s = new Script()
  const err = await failure(U.rollback(none, s.ops()))
  expect(err.message).toContain("no previous")
  expect(s.calls).toEqual([])
  // If the older version won't come up, the newer one goes back, and it says so.
  binary = installed("old")
  await run(U.apply(candidateFor(binary, "new"), binary, new Script().ops()))
  s = new Script()
  s.failStart = new Error("refuses this database")
  s.startFailures = 1
  const back = await failure(U.rollback(binary, s.ops()))
  expect(back.message).toContain("refuses this database")
  expect(read(binary)).toBe("new")
})

test("downgrade decision", () => {
  const cases: ReadonlyArray<[string, string, boolean, boolean, string]> = [
    ["0.2.0", "0.3.0", false, true, ""],
    ["0.2.0", "0.2.0", false, false, "same"],
    ["0.3.0", "0.2.0", false, false, "downgrade"],
    ["0.3.0", "0.2.0", true, true, ""],
    ["0.2.0", "0.2.0", true, false, "same"],
    ["dev", "0.2.0", true, false, "unknown"]
  ]
  for (const [current, target, allow, proceed, kind] of cases) {
    expect(U.decideVersion(current, target, allow)).toEqual({ proceed, kind })
  }
})

test("assets", () => {
  const cases: ReadonlyArray<[string, string, string, string]> = [
    ["win32", "amd64", "local-base.exe", "local-base-windows-x64.zip"],
    ["darwin", "arm64", "local-base-macos-arm64", "local-base-effect-macos-arm64.zip"],
    ["darwin", "amd64", "local-base-macos-x64", "local-base-effect-macos-x64.zip"],
    ["linux", "amd64", "local-base-linux-x64", "local-base-effect-linux-x64.tar.gz"],
    ["linux", "arm64", "local-base-linux-arm64", "local-base-effect-linux-arm64.tar.gz"]
  ]
  for (const [goos, goarch, binary, archive] of cases) {
    expect([U.assetBinary(goos, goarch), U.assetArchive(goos, goarch)]).toEqual([binary, archive])
  }
  expect(U.assetBinary("windows", "amd64")).toBe("")
})

// A rollback lets go of the newer version's records only once the previous version is in place and
// running. If it can't get there, they stay, since the newer version is still the one in use.
test("rollback runs onPrevious only once the previous version is in", async () => {
  const setUp = async () => {
    const binary = installed("old")
    await run(U.apply(candidateFor(binary, "new"), binary, new Script().ops()))
    return { binary, s: new Script() }
  }
  let { binary, s } = await setUp()
  await run(U.rollback(binary, s.ops(true)))
  expect(s.calls).toEqual(["stop", "start", "previous", "smoke"])
  ;({ binary, s } = await setUp())
  s.failStop = new Error("will not stop")
  await failure(U.rollback(binary, s.ops(true)))
  expect(s.calls).not.toContain("previous")
  expect(read(binary)).toBe("new")
  ;({ binary, s } = await setUp())
  s.failStart = new Error("refuses this database")
  s.startFailures = 1
  await failure(U.rollback(binary, s.ops(true)))
  expect(s.calls).not.toContain("previous")
  expect(read(binary)).toBe("new")
})

// ---- the test key (testkey_off_test.go, testkey_on_test.go)

// A build without a defined test key trusts exactly the release keys.
test("a default build trusts only the release keys", () => {
  expect(U.trustedKeys()).toEqual([...U.RELEASE_KEYS])
  expect(extraKeys()).toEqual([])
  expect(builtWithTestKey()).toBe(false)
})

test("a test key build trusts its key", () => {
  const k: KeyPair = newKey("test")
  expect(extraKeysOf(`test:${k.listed.public}`)).toEqual([k.listed])
  expect(extraKeysOf("")).toEqual([])
  expect(extraKeysOf(undefined)).toEqual([])
})

// Go's Candidate.Remove drops os.RemoveAll's error: cleanup never replaces an outcome.
test("removing a candidate that cannot be removed is not an error", () => {
  const parent = tempDir()
  const dir = join(parent, "c")
  fs.mkdirSync(dir)
  fs.writeFileSync(join(dir, "local-base.new"), "x")
  fs.chmodSync(dir, 0o500)
  try {
    expect(() =>
      U.removeCandidate({ path: join(dir, "local-base.new"), dir, version: "1.2.3", sha256: "", keyId: "" })
    ).not.toThrow()
  } finally {
    fs.chmodSync(dir, 0o700)
  }
})
