// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A release found, downloaded, verified and swapped in, and the swap undone. */
import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import * as fs from "node:fs"
import { basename, dirname, join } from "node:path"
import { extraKeys, extraKeysOf } from "../../src/upgrade/testkey.ts"
import * as U from "../../src/upgrade/upgrade.ts"
import {
  failure,
  LINUX,
  LINUX_ARCHIVE,
  LINUX_BINARY,
  MACOS,
  newKey,
  release,
  type ReleaseParts,
  run,
  serve,
  serveWith,
  sha256,
  targz,
  type TarEntry,
  tempDir
} from "./helpers.ts"

const bytes = (text: string) => new TextEncoder().encode(text)
const read = (path: string) => fs.readFileSync(path, "utf8")

describe("a signature", () => {
  const [a, b, unlisted] = [newKey("a"), newKey("b"), newKey("c")]
  const body = bytes("the checksums\n")
  const revoked = { ...a.listed, revoked: true }
  const signatureOf = (line: string) => line.split(" ")[1] ?? ""
  test.each<[string, ReadonlyArray<U.Key>, string, string | undefined]>([
    ["by a listed key", [a.listed], a.sign(body), "a"],
    ["by either of two", [a.listed, b.listed], b.sign(body), "b"],
    ["beside another by a key nobody knows", [b.listed], a.sign(body) + b.sign(body), "b"],
    ["beside a revoked key's", [revoked, b.listed], a.sign(body) + b.sign(body), "b"],
    ["by a revoked key, however valid", [revoked], a.sign(body), undefined],
    ["by an unknown key", [a.listed], unlisted.sign(body), undefined],
    ["by another key under a listed name", [a.listed], `a ${signatureOf(unlisted.sign(body))}`, undefined],
    ["over something else", [a.listed], a.sign(bytes("other checksums\n")), undefined],
    ["that isn't there", [a.listed], "", undefined],
    ["that isn't one", [a.listed], "not a signature\n", undefined],
    ["that isn't base64", [a.listed], "a !!!\n", undefined]
  ])("%s", (_, keys, signature, accepted) => {
    const by = U.verifySignature(body, bytes(signature), keys)
    expect(by instanceof U.UpgradeError ? undefined : by).toBe(accepted)
  })
})

test("a build trusts only the release keys, each well formed and named once, unless it was made with a test key", () => {
  expect(U.trustedKeys()).toEqual([...U.RELEASE_KEYS])
  expect(U.ready(U.RELEASE_KEYS)).toBe(true)
  expect(U.RELEASE_KEYS.map((k) => U.decodeBase64(k.public)?.length)).toEqual(U.RELEASE_KEYS.map(() => 32))
  expect(new Set(U.RELEASE_KEYS.map((k) => k.id)).size).toBe(U.RELEASE_KEYS.length)
  expect([extraKeys(), extraKeysOf(""), extraKeysOf(undefined)]).toEqual([[], [], []])
  const { listed } = newKey("test")
  expect(extraKeysOf(`test:${listed.public}`)).toEqual([listed])
})

test.each([
  ["the name it's asked for", `${"a".repeat(64)}  one.tar.gz\n${"b".repeat(64)} *two.zip\n`, "b".repeat(64)],
  ["nothing", "", undefined],
  ["another name", `${"a".repeat(64)}  other\n`, undefined],
  ["a short sum", "short  two.zip\n", undefined],
  ["no hexadecimal sum", `${"z".repeat(64)}  two.zip\n`, undefined]
])("a list of checksums with %s", (_, list, want) => {
  const found = U.findChecksum(bytes(list), "two.zip")
  expect(found instanceof U.UpgradeError ? undefined : found).toBe(want)
})

describe("preparing a release", () => {
  const key = newKey("k1")
  const preparing = (parts: ReleaseParts = {}, options: Partial<U.PrepareOptions<never>> = {}) => {
    const { url, asked } = serve("v1.2.3", release(key, "1.2.3", parts))
    const dir = tempDir()
    const platform = parts.platform ?? LINUX
    const given = { tag: "v1.2.3", ...platform, dir, keys: [key.listed], run: U.runVersion, ...options }
    return { dir, asked, candidate: U.prepare({ api: "", files: url }, given) }
  }

  test.each([
    ["a .tar.gz", LINUX],
    ["a .zip", MACOS]
  ])("leaves its verified binary, alone, in a private directory: %s", async (_, platform) => {
    const c = await run(preparing({ platform }).candidate)
    expect([c.version, c.keyId, c.sha256]).toEqual(["1.2.3", "k1", sha256(fs.readFileSync(c.path))])
    expect([c.path, dirname(c.path)].map((path) => fs.statSync(path).mode & 0o777)).toEqual([0o755, 0o700])
    expect(fs.readdirSync(c.dir)).toEqual(["local-base.new"])
  })

  const inside = (entry: Partial<TarEntry>) => targz({ name: "./" + LINUX_BINARY, body: bytes("x\n"), ...entry })
  test.each<[string, ReleaseParts, string]>([
    ["whose archive isn't the one its checksum is for", { swappedFor: inside({}) }, "does not match its checksum"],
    ["with no signature", { signature: undefined }, "no signature to verify"],
    ["signed by another key", { signature: newKey("other").sign }, "signature"],
    ["with no checksum for this platform", { checksums: `${"a".repeat(64)}  other.tar.gz\n` }, "checksum"],
    ["that says it's another version", { reports: "9.9.9" }, `reports "9.9.9"`],
    ["with no binary in it", { archive: targz() }, "does not hold"],
    ["whose binary is a link", { archive: inside({ type: "2", linkname: "/bin/sh" }) }, "regular"],
    ["whose binary has a path out", { archive: inside({ name: "../../" + LINUX_BINARY }) }, "does not hold"],
    ["whose binary is too large", { archive: inside({ body: new Uint8Array(2048) }) }, "limit"]
  ])("refuses one %s, and leaves nothing", async (_, parts, says) => {
    const { dir, candidate } = preparing(parts, { maxBinary: 1024 })
    expect((await failure(candidate)).message).toContain(says)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  test("removes the downloads of killed upgrades, and only those", async () => {
    const { dir, candidate } = preparing()
    const killed = Bun.spawnSync([process.execPath, "--version"]).pid
    const running = `.local-base-upgrade-${process.pid}-abc`
    for (const name of [`.local-base-upgrade-${killed}-abc`, running]) fs.mkdirSync(join(dir, name))
    expect(fs.readdirSync(dir).length).toBe(2)
    const c = await run(candidate)
    expect(fs.readdirSync(dir).sort()).toEqual([basename(c.dir), running].sort())
  })

  test("downloads nothing with no key to verify by, and no archive before the signature is good", async () => {
    const keyless = preparing({}, { keys: [] })
    expect(await failure(keyless.candidate)).toBeInstanceOf(U.GateError)
    expect(keyless.asked).toEqual([])
    const unsigned = preparing({ signature: newKey("other").sign })
    await failure(unsigned.candidate)
    expect(unsigned.asked).not.toContain(`/v1.2.3/${LINUX_ARCHIVE}`)
  })
})

describe("a download", () => {
  const fetching = (url: string) => failure(U.fetchBytes({ api: "", files: url }, url + "/x", 1024))

  test.each([
    ["https://github.com/x", true],
    ["http://127.0.0.1:9/x", true],
    ["HTTP://LOCALHOST:9/x", true],
    ["http://[::1]:9/x", true],
    ["http://[::ffff:127.0.0.1]/x", true],
    ["http://u:p@127.0.0.1/x", true],
    ["http://a@b@127.0.0.1/x", true],
    ["http://github.com/x", false],
    ["http://192.168.1.5/x", false],
    ["ftp://github.com/x", false],
    ["https:///x", false],
    ["", false],
    // Refused as written: a URL parser would fetch evil.com, or read 127.1 as this computer.
    ["http://evil.com\\@127.0.0.1/x", false],
    ["https://good.example\\@evil.com/x", false],
    ["http://127.0.0.1\\evil.com/x", false],
    ["http://u p@127.0.0.1/x", false],
    ["http://loc\talhost/x", false],
    ["http://127.1/x", false],
    ["http://%6cocalhost/x", false],
    ["http://localhost./x", false]
  ])("from %p is allowed: %p", (url, allowed) => {
    expect(U.allowedURL(url)).toBe(allowed)
  })

  test("stops at its size limit", async () => {
    expect((await fetching(serveWith(() => new Response(new Uint8Array(2048))))).message).toContain("limit")
  })

  test("follows no redirect to plain HTTP, and at most four others", async () => {
    const downgrade = serveWith(() => Response.redirect("http://downgrade.example/file", 302))
    expect((await fetching(downgrade)).message).toContain("refused a redirect to http://downgrade.example")
    let hops = 0
    const loop = serveWith((req) => {
      hops++
      return Response.redirect(new URL("/again", req.url).href, 302)
    })
    expect((await fetching(loop)).message).toContain("too many redirects")
    expect(hops).toBe(5)
  })
})

describe("asking for the latest release", () => {
  const TAG = { tag_name: "v1.2.3", html_url: "https://example.test/r" }
  const answered = (body: string | null, init?: ResponseInit) => {
    const requests: Array<{ method: string; search: string; headers: Record<string, string> }> = []
    const api = serveWith((req) => {
      requests.push({ method: req.method, search: new URL(req.url).search, headers: Object.fromEntries(req.headers) })
      return new Response(body, init)
    })
    return { requests, ask: (etag = "") => U.latest({ api: api + "/latest", files: "" }, etag) }
  }

  test("says nothing of who asks", async () => {
    const { requests, ask } = answered(JSON.stringify(TAG), { headers: { ETag: `"abc"` } })
    expect(await run(ask())).toEqual({ tag: TAG.tag_name, url: TAG.html_url, etag: `"abc"`, notModified: false })
    const transport = { host: expect.anything(), connection: expect.anything() }
    const headers = { accept: "application/vnd.github+json", "user-agent": "local-base" }
    expect(requests).toEqual([{ method: "GET", search: "", headers: { ...transport, ...headers } }])
  })

  test("again sends the last answer's tag, and may be told nothing changed", async () => {
    const { requests, ask } = answered(null, { status: 304 })
    expect((await run(ask(`"abc"`))).notModified).toBe(true)
    expect(requests[0]?.headers["if-none-match"]).toBe(`"abc"`)
  })

  test("too often says when to ask again", async () => {
    const at = Math.floor(Date.now() / 1000) + 3600
    const headers = { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(at) }
    const limited = await failure(answered("{}", { status: 403, headers }).ask())
    expect(limited).toMatchObject({ _tag: "RateLimited", reset: new Date(at * 1000) })
    expect(limited.message).toStartWith("GitHub's rate limit was reached. It resets at ")
    expect(await failure(answered("", { status: 429 }).ask())).toBeInstanceOf(U.RateLimited)
  })

  test.each([
    ["an error", "boom", 500, "GitHub answered HTTP 500"],
    ["no JSON", "not json", 200, "GitHub's answer could not be read"],
    ["more than JSON", `{"tag_name":"v2.0.0"} trailing`, 200, "GitHub's answer could not be read"]
  ])("fails on %s", async (_, body, status, says) => {
    expect((await failure(answered(body, { status }).ask())).message).toBe(says)
  })

  test("needs HTTPS", async () => {
    const asked = U.latest({ api: "http://example.com/x", files: "" }, "")
    expect((await failure(asked)).message).toContain("must be HTTPS")
  })
})

test.each<[string, string, { newer: boolean; known: boolean }]>([
  ["0.2.0", "v0.2.1", { newer: true, known: true }],
  ["0.10.0", "v0.9.0", { newer: false, known: true }],
  ["0.2.0", "v0.2.0", { newer: false, known: true }],
  ["0.2.0", "kokoro-v0.0.2", { newer: false, known: false }],
  ["0.2.0", "v1.2", { newer: false, known: false }],
  ["0.2.0", "v1.2.3-rc1", { newer: false, known: false }],
  ["dev", "v1.0.0", { newer: false, known: false }]
])("from %s, %s is %p", (current, tag, want) => {
  expect(U.compare(current, tag)).toEqual(want)
})

test.each([
  ["0.2.0", "0.3.0", false, { proceed: true, kind: "" }],
  ["0.2.0", "0.2.0", true, { proceed: false, kind: "same" }],
  ["0.3.0", "0.2.0", false, { proceed: false, kind: "downgrade" }],
  ["0.3.0", "0.2.0", true, { proceed: true, kind: "" }],
  ["dev", "0.2.0", true, { proceed: false, kind: "unknown" }]
])("going from %s to %s, a downgrade allowed %p: %p", (current, target, allowed, want) => {
  expect(U.decideVersion(current, target, allowed)).toEqual(want)
})

test.each([
  ["win32", "amd64", "local-base.exe", "local-base-windows-x64.zip"],
  ["darwin", "arm64", "local-base-macos-arm64", "local-base-macos-arm64.zip"],
  ["darwin", "amd64", "local-base-macos-x64", "local-base-macos-x64.zip"],
  ["linux", "amd64", "local-base-linux-x64", "local-base-linux-x64.tar.gz"],
  ["linux", "arm64", "local-base-linux-arm64", "local-base-linux-arm64.tar.gz"],
  ["plan9", "amd64", "", ""]
])("a release for %s/%s is %s in %s", (goos, goarch, binary, archive) => {
  expect([U.assetBinary(goos, goarch), U.assetArchive(goos, goarch)]).toEqual([binary, archive])
})

/** The gateway around a swap: each step fails with the next of its errors, and then works. */
const gateway = (fails: { stop?: Array<string>; start?: Array<string>; smoke?: Array<string> } = {}) => {
  const calls: Array<keyof U.Ops> = []
  const step = (name: keyof typeof fails) =>
    Effect.suspend(() => {
      calls.push(name)
      const problem = fails[name]?.shift()
      return problem === undefined ? Effect.void : Effect.fail(new Error(problem))
    })
  return { calls, ops: { stop: step("stop"), start: step("start"), smoke: step("smoke") } satisfies U.Ops }
}

const installed = (content = "old") => {
  const binary = join(tempDir(), "local-base")
  fs.writeFileSync(binary, content, { mode: 0o755 })
  const previous = binary + U.PREVIOUS_SUFFIX
  return { binary, previous, now: () => [read(binary), fs.existsSync(previous) ? read(previous) : undefined] }
}

const candidateFor = (binary: string): U.Candidate => {
  const dir = fs.mkdtempSync(join(dirname(binary), ".local-base-upgrade-"))
  const path = join(dir, "new")
  fs.writeFileSync(path, "new", { mode: 0o755 })
  return { path, dir, version: "1.2.3", sha256: sha256(bytes("new")), keyId: "" }
}

describe("swapping a release in", () => {
  test("never writes the installed file, and keeps it as the previous one", async () => {
    const { binary, previous, now } = installed()
    const { ino } = fs.statSync(binary)
    const { calls, ops } = gateway()
    const candidate = candidateFor(binary)
    await run(U.apply(candidate, binary, ops))
    expect(calls).toEqual(["stop", "start", "smoke"])
    expect(now()).toEqual(["new", "old"])
    expect(fs.statSync(previous).ino).toBe(ino)
    expect(fs.existsSync(candidate.dir)).toBe(false)
  })

  test.each<[string, Parameters<typeof gateway>[0], object, string, Array<string | undefined>, Array<string>]>([
    [
      "when the gateway won't stop, changes nothing",
      { stop: ["a backend survived"] },
      { _tag: "ApplyError", rolledBack: false },
      "nothing was changed: a backend survived",
      ["old", undefined],
      ["stop", "start"]
    ],
    [
      "when it won't start, goes back",
      { start: ["not ready"] },
      { _tag: "ApplyError", rolledBack: true },
      "not ready",
      ["old", "new"],
      ["stop", "start", "start"]
    ],
    [
      "when neither version starts, goes back and says so",
      { start: ["not ready", "nor the old one"] },
      { _tag: "ApplyError", rolledBack: true },
      "did not come back either: nor the old one",
      ["old", "new"],
      ["stop", "start", "start"]
    ],
    [
      "when only its smoke test fails, stays",
      { smoke: ["no model installed"] },
      { _tag: "SmokeFailed" },
      "no model installed",
      ["new", "old"],
      ["stop", "start", "smoke"]
    ]
  ])("%s", async (_, fails, error, says, files, steps) => {
    const { binary, now } = installed()
    const { calls, ops } = gateway(fails)
    const err = await failure(U.apply(candidateFor(binary), binary, ops))
    expect(err).toMatchObject(error)
    expect(err.message).toContain(says)
    expect([now(), calls as Array<string>]).toEqual([files, steps])
  })

  test("finishes when it's interrupted, so the gateway is back", async () => {
    const { binary, now } = installed()
    const { calls, ops } = gateway()
    const swapping = Effect.runFork(
      U.apply(candidateFor(binary), binary, { ...ops, stop: Effect.andThen(Effect.sleep(20), ops.stop) })
    )
    await Effect.runPromise(Fiber.interrupt(swapping))
    expect(calls.slice(0, 2)).toEqual(["stop", "start"])
    expect(now()).toEqual(["new", "old"])
  })

  test("refuses one that changed after it was verified", async () => {
    const { binary, now } = installed()
    const candidate = candidateFor(binary)
    fs.writeFileSync(candidate.path, "tampered")
    const { calls, ops } = gateway()
    expect((await failure(U.apply(candidate, binary, ops))).message).toContain("changed after it was verified")
    expect([now(), calls]).toEqual([
      ["old", undefined],
      ["stop", "start"]
    ])
  })

  test("doesn't fail for a candidate it can't clean up", async () => {
    const { binary } = installed()
    const candidate = candidateFor(binary)
    fs.mkdirSync(join(candidate.dir, "stuck"))
    fs.writeFileSync(join(candidate.dir, "stuck", "file"), "")
    fs.chmodSync(join(candidate.dir, "stuck"), 0o500)
    await run(U.apply(candidate, binary, gateway().ops))
    fs.chmodSync(join(candidate.dir, "stuck"), 0o700)
    expect(read(binary)).toBe("new")
  })
})

describe("going back to the previous version", () => {
  const upgraded = async () => {
    const at = installed()
    await run(U.apply(candidateFor(at.binary), at.binary, gateway().ops))
    return at
  }

  test("swaps the two, and can be undone the same way", async () => {
    const { binary, now } = await upgraded()
    const { calls, ops } = gateway()
    await run(U.rollback(binary, ops))
    expect([now(), calls]).toEqual([
      ["old", "new"],
      ["stop", "start", "smoke"]
    ])
    await run(U.rollback(binary, gateway().ops))
    expect(now()).toEqual(["new", "old"])
  })

  test("with none to go back to touches nothing", async () => {
    const { binary } = installed()
    const { calls, ops } = gateway()
    expect((await failure(U.rollback(binary, ops))).message).toContain("no previous")
    expect(calls).toEqual([])
  })

  test.each([
    ["won't start", { start: ["refuses this database"] }, "so this version is back: refuses this database"],
    ["and this one won't start", { start: ["refuses", "so does this"] }, "neither did this one: so does this"],
    ["can't be tried, the gateway not stopping", { stop: ["busy"] }, "nothing was changed: busy"]
  ])("that %s keeps this one", async (_, fails, says) => {
    const { binary, now } = await upgraded()
    expect((await failure(U.rollback(binary, gateway(fails).ops))).message).toContain(says)
    expect(now()).toEqual(["new", "old"])
  })
})
