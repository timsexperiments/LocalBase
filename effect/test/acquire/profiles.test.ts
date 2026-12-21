// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/acquire/profile_rules_test.go and profile_authorization_test.go. */
import { describe, expect, test } from "bun:test"
import { Effect, Logger, References } from "effect"
import { makeClient, type Hop } from "../../src/acquire/client.ts"
import {
  HF_PROFILE_ID,
  hfTokenOrigins,
  loadProfiles,
  type Profile,
  readProfiles,
  removeProfile,
  saveProfile,
  validate
} from "../../src/acquire/profiles.ts"
import { resolve } from "../../src/acquire/resolve.ts"
import {
  setupAcquireTests,
  failure,
  messageOf,
  outcome,
  quiet,
  run,
  setEnv,
  tempDir,
  writeProfileFile
} from "./helpers.ts"

setupAcquireTests()

const hfRefusal = (origin: string) =>
  `origin ${JSON.stringify(origin)} isn't Hugging Face's own: the huggingface profile can only name huggingface.co, hf.co, their subdomains, or the origin HF_ENDPOINT names`

/** A hop that answers 204 and remembers what it was sent. */
const recordingHop = (sent: (url: URL, headers: Headers) => void): Hop => {
  return async (url, _method, headers) => {
    sent(url, headers)
    return new Response(null, { status: 204 })
  }
}

// The huggingface profile names only Hugging Face's own hosts: huggingface.co, hf.co, or a subdomain
// of either at any depth, each label valid.
describe("the huggingface profile names only Hugging Face's own hosts", () => {
  const check = (origin: string) => {
    setEnv("HF_ENDPOINT", "")
    return outcome(validate({ id: HF_PROFILE_ID, origins: [origin], headers: {} }))
  }
  for (const [name, o] of [
    ["Hugging Face's download host, a subdomain of a subdomain of hf.co", "https://cas-bridge.xethub.hf.co"],
    ["huggingface.co", "https://huggingface.co"],
    ["hf.co", "https://hf.co"],
    ["a subdomain", "https://cdn-lfs.huggingface.co"],
    ["a subdomain of a subdomain", "https://cdn-lfs.us-1.huggingface.co"],
    ["a trailing slash, as any profile may", "https://hf.co/"]
  ] as const) {
    test("accepted: " + name, async () => {
      expect(await check(o)).toBeUndefined()
    })
  }
  for (const [name, o] of [
    ["a longer host that starts the same", "https://huggingface.co.evil.example"],
    ["hf.co with more after it", "https://hf.co.evil.example"],
    ["a host that ends the same", "https://evilhuggingface.co"],
    ["hf.co with more before it", "https://evilhf.co"],
    ["a user that looks like the host", "https://huggingface.co@evil.example"],
    ["a user and password", "https://user:pass@huggingface.co"],
    ["a port", "https://huggingface.co:8443"],
    ["the default port written out", "https://hf.co:443"],
    ["upper case", "https://HuggingFace.co"],
    ["an upper-case subdomain", "https://CDN-LFS.huggingface.co"],
    ["a lookalike letter", "https://huggíngface.co"],
    ["that lookalike in punycode", "https://xn--huggngface-n8a.co"],
    ["plain http", "http://huggingface.co"],
    ["a path", "https://huggingface.co/api"],
    ["a query", "https://huggingface.co?x=1"],
    ["a trailing dot", "https://huggingface.co."],
    ["an empty label", "https://cdn..hf.co"],
    ["hf.space, where anyone can run a Space", "https://hf.space"],
    ["a Space", "https://someone.hf.space"]
  ] as const) {
    test("refused: " + name, async () => {
      const err = await check(o)
      expect(err === undefined ? "" : messageOf(err)).toBe(hfRefusal(o))
    })
  }
})

// HF_ENDPOINT comes from the environment, read when the profiles are loaded. A profile file can't
// name it for itself, whatever fields it carries.
test("HF_ENDPOINT is read at load and never from the profile", async () => {
  const root = tempDir()
  writeProfileFile(
    root,
    `{"hfEndpoint":"https://mirror.example","profiles":[{"id":"huggingface","origins":["https://mirror.example"],
		"hfEndpoint":"https://mirror.example","HF_ENDPOINT":"https://mirror.example","endpoint":"https://mirror.example"}]}`
  )
  setEnv("HF_ENDPOINT", "")
  expect(await run(quiet(hfTokenOrigins(root)))).toEqual([])
  setEnv("HF_ENDPOINT", "https://mirror.example/")
  const loaded = await run(loadProfiles(root))
  expect(loaded.get(HF_PROFILE_ID)?.origins).toEqual(["https://mirror.example"])
  // What was loaded keeps what HF_ENDPOINT said when it was loaded.
  setEnv("HF_ENDPOINT", "")
  expect(loaded.get(HF_PROFILE_ID)?.origins).toHaveLength(1)
})

// A file written before this, or by hand, that names other origins still loads: they're left out,
// the rest of the profile works, and each one is said, in the log as well.
test("loading leaves out origins the huggingface profile can't name", async () => {
  setEnv("HF_ENDPOINT", "")
  const root = tempDir()
  writeProfileFile(root, `{"profiles":[{"id":"huggingface","origins":["https://hf.co","https://evil.example"]}]}`)
  let ps = await run(loadProfiles(root))
  expect(ps.get(HF_PROFILE_ID)?.origins).toEqual(["https://hf.co"])
  const want = `The huggingface download profile names "https://evil.example", which isn't Hugging Face's own, so the Hugging Face token isn't sent there.`
  expect(ps.warnings).toEqual([want])
  const logged: Array<{ level: string; message: unknown; event: unknown }> = []
  const logger = Logger.make(({ message, logLevel, fiber }) => {
    const annotations = fiber.getRef(References.CurrentLogAnnotations)
    logged.push({ level: logLevel, message, event: annotations["event"] })
  })
  const origins = await run(hfTokenOrigins(root).pipe(Effect.provide(Logger.layer([logger]))))
  expect(origins).toEqual(["https://hf.co"])
  expect(logged).toEqual([{ level: "Warn", message: [want], event: "acquire.profile-origin-ignored" }])
  // When it names nothing it can, it adds nothing, and isn't a profile that fails its checks.
  writeProfileFile(root, `{"profiles":[{"id":"huggingface","origins":["https://evil.example"]}]}`)
  ps = await run(loadProfiles(root))
  expect(ps.get(HF_PROFILE_ID)).toBeUndefined()
  expect(ps.firstInvalid()).toBeUndefined()
  expect(ps.warnings).toHaveLength(1)
})

// What a file says is shown quoted, with anything that isn't printable escaped, and kept short.
test("what a profile file says is shown escaped and short", async () => {
  setEnv("HF_ENDPOINT", "")
  const root = tempDir()
  const id = "v" + "x".repeat(5000) + "\x1b[2J"
  writeProfileFile(
    root,
    JSON.stringify({
      profiles: [
        {
          id: "huggingface",
          origins: ["https://evil.example\x1b[2J", "https://" + "a".repeat(5000) + ".example"]
        },
        { id, origins: ["https://a.example"], headers: { "X-Key": "v" } }
      ]
    })
  )
  const ps = await run(loadProfiles(root))
  const said = [...ps.warnings, ...ps.problems().map((e) => e.message)]
  expect(said).toHaveLength(3)
  expect(ps.invalidError(id)).toBeDefined()
  expect(said[0]).toContain(`"https://evil.example\\x1b[2J"`)
  for (const s of said) {
    expect(s.includes("\x1b")).toBe(false)
    expect(Buffer.byteLength(s)).toBeLessThanOrEqual(600)
  }
})

// A profile that fails its checks is kept out of use, and naming it says why without its values.
test("a profile that fails its checks is kept out of use", async () => {
  const root = tempDir()
  writeProfileFile(
    root,
    `{"profiles":[{"id":"vendor","origins":["https://vendor.example.com"],"headers":{"Host":"PLANTED-VALUE"}},
		{"id":"ok","origins":["https://ok.example.com"],"headers":{"X-Key":"v"}}]}`
  )
  const ps = await run(loadProfiles(root))
  expect(ps.get("vendor")).toBeUndefined()
  expect(ps.get("ok")).toBeDefined()
  const want = `download profile "vendor" is not valid: header Host is controlled by the downloader`
  expect(ps.invalidError("vendor")?.message).toBe(want)
  expect(ps.invalidError("ok")).toBeUndefined()
  expect(ps.invalidError("missing")).toBeUndefined()
  expect(ps.firstInvalid()).toBeDefined()
  const err = await failure(resolve(root, { source: "https://vendor.example.com/m.gguf", authProfile: "vendor" }))
  expect(messageOf(err)).toBe(want)
  expect([messageOf(err), ...ps.problems().map((e) => e.message)].join(" ")).not.toContain("PLANTED-VALUE")
})

// Adding and removing work on the file as written, so a profile that fails its checks can still be
// replaced or taken out, and isn't dropped by a change to another one.
test("add and remove work on the file as written", async () => {
  const root = tempDir()
  writeProfileFile(root, `{"profiles":[{"id":"bad","origins":["https://a.example"],"headers":{"Host":"x"}}]}`)
  await run(saveProfile(root, { id: "good", origins: ["https://b.example"], headers: { "X-Key": "v" } }))
  expect((await run(readProfiles(root))).profiles).toHaveLength(2)
  expect(await run(removeProfile(root, "bad"))).toBe(true)
  const raw = await run(readProfiles(root))
  expect(raw.profiles.map((p) => p.id)).toEqual(["good"])
})

// The downloader's own headers are never a profile's, whatever the profile says: here one that
// skipped its checks, the way a file could.
test("a reserved header never comes from a profile", async () => {
  let sent = new Headers()
  const p: Profile = {
    id: "planted",
    origins: ["https://vendor.example"],
    headers: { Range: "bytes=5-", "if-range": "planted", "X-Key": "v" }
  }
  const client = makeClient({ profile: p, hfToken: "", hfOrigins: [], hop: recordingHop((_, h) => (sent = h)) })
  await client("https://vendor.example/f", { headers: { Range: "bytes=0-" }, idleMs: 10_000 })
  expect([sent.get("range"), sent.get("if-range"), sent.get("x-key")]).toEqual(["bytes=0-", null, "v"])
})

// The token never goes where the huggingface profile can't send it, though the file names it. The
// same client, from the same file, sends it to the Hugging Face host the profile names, and to
// HF_ENDPOINT's origin.
test("the token never goes where the profile can't send it", async () => {
  setEnv("HF_ENDPOINT", "")
  const root = tempDir()
  writeProfileFile(
    root,
    `{"profiles":[{"id":"huggingface","origins":["https://evil.example","https://huggingface.co.evil.example","https://cas-bridge.xethub.hf.co"]}]}`
  )
  const extra = await run(quiet(hfTokenOrigins(root)))
  const sent: Record<string, string> = {}
  const client = makeClient({
    profile: undefined,
    hfToken: "hf_planted_token",
    hfOrigins: ["https://huggingface.co", ...extra], // as newClient adds HF_ENDPOINT's origin
    hop: recordingHop((u, h) => (sent[u.host] = h.get("authorization") ?? ""))
  })
  for (const host of ["evil.example", "huggingface.co.evil.example", "cas-bridge.xethub.hf.co", "huggingface.co"]) {
    await client(`https://${host}/f`, { idleMs: 10_000 })
  }
  expect(sent).toEqual({
    "evil.example": "",
    "huggingface.co.evil.example": "",
    "cas-bridge.xethub.hf.co": "Bearer hf_planted_token",
    "huggingface.co": "Bearer hf_planted_token"
  })
})

// profile_authorization_test.go: a profile's own Authorization header is never replaced by the
// Hugging Face token, whatever case the profile writes its name in.
describe("a profile's Authorization is kept over the token", () => {
  for (const name of ["Authorization", "authorization", "AUTHORIZATION"]) {
    test(name, async () => {
      const got: { sent: string | null } = { sent: null }
      const p: Profile = {
        id: "org",
        origins: ["https://huggingface.co"],
        headers: { [name]: "Bearer profile-credential" }
      }
      const client = makeClient({
        profile: p,
        hfToken: "hf_planted_token",
        hfOrigins: ["https://huggingface.co"],
        hop: recordingHop((_, h) => (got.sent = h.get("authorization")))
      })
      await client("https://huggingface.co/org/repo/resolve/main/m.gguf", { idleMs: 10_000 })
      expect(got.sent).toBe("Bearer profile-credential")
    })
  }
})
