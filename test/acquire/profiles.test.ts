// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Download profiles: whose headers and token go to which host. */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { makeClient } from "../../src/acquire/client.ts"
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
import { failureOf, run, setEnv } from "../effects.ts"
import { capture } from "../runtime/logs.ts"
import { tempDir } from "../tempDirs.ts"
import { writeProfiles } from "./helpers.ts"

const hf = (...origins: ReadonlyArray<string>) => ({ id: HF_PROFILE_ID, origins, headers: {} })

test.each([
  "https://cas-bridge.xethub.hf.co",
  "https://huggingface.co",
  "https://hf.co",
  "https://hf.co/",
  "https://cdn-lfs.us-1.huggingface.co"
])("the huggingface profile may name %s", async (origin) => {
  expect(await failureOf(validate(hf(origin)))).toBeUndefined()
})

test.each([
  "https://huggingface.co.evil.example",
  "https://hf.co.evil.example",
  "https://evilhuggingface.co",
  "https://evilhf.co",
  "https://huggingface.co@evil.example",
  "https://user:pass@huggingface.co",
  "https://huggingface.co:8443",
  "https://hf.co:443",
  "https://HuggingFace.co",
  "https://huggíngface.co",
  "https://xn--huggngface-n8a.co",
  "http://huggingface.co",
  "https://huggingface.co/api",
  "https://huggingface.co?x=1",
  "https://huggingface.co.",
  "https://cdn..hf.co",
  "https://hf.space",
  "https://someone.hf.space"
])("the huggingface profile may not name %s", async (origin) => {
  expect((await failureOf(validate(hf(origin))))?.message).toBe(
    `origin ${JSON.stringify(origin)} isn't Hugging Face's own: the huggingface profile can only name huggingface.co, hf.co, their subdomains, or the origin HF_ENDPOINT names`
  )
})

test("another Hugging Face host comes from the environment when profiles load, never from their file", async () => {
  const root = tempDir()
  const mirror = "https://mirror.example"
  writeProfiles(root, { ...hf(mirror), hfEndpoint: mirror, HF_ENDPOINT: mirror, endpoint: mirror })
  expect(await run(hfTokenOrigins(root))).toEqual([])
  setEnv({ HF_ENDPOINT: `${mirror}/` })
  const loaded = await run(loadProfiles(root))
  setEnv({ HF_ENDPOINT: undefined })
  expect(loaded.get(HF_PROFILE_ID)?.origins).toEqual([mirror])
})

test("origins the huggingface profile may not name are left out, each with a warning", async () => {
  const root = tempDir()
  const EVIL = "https://evil.example"
  writeProfiles(root, hf("https://hf.co", EVIL))
  const loaded = await run(loadProfiles(root))
  expect(loaded.get(HF_PROFILE_ID)?.origins).toEqual(["https://hf.co"])
  const warning = `The huggingface download profile names "${EVIL}", which isn't Hugging Face's own, so the Hugging Face token isn't sent there.`
  expect(loaded.warnings).toEqual([warning])
  const logs = capture()
  expect(await run(hfTokenOrigins(root).pipe(Effect.provide(logs.layer)))).toEqual(["https://hf.co"])
  expect(logs.events("acquire.profile-origin-ignored")).toMatchObject([{ level: "Warn", message: warning }])

  writeProfiles(root, hf(EVIL))
  const nothingLeft = await run(loadProfiles(root))
  expect(nothingLeft.get(HF_PROFILE_ID)).toBeUndefined()
  expect(nothingLeft.firstInvalid()).toBeUndefined()
  expect(nothingLeft.warnings).toHaveLength(1)
})

test("what a profile file says is shown escaped and short", async () => {
  const root = tempDir()
  const id = `v${"x".repeat(5000)}\x1b[2J`
  writeProfiles(root, hf("https://evil.example\x1b[2J", `https://${"a".repeat(5000)}.example`), {
    ...{ id, origins: ["https://a.example"], headers: { "X-Key": "v" } }
  })
  const loaded = await run(loadProfiles(root))
  const said = [...loaded.warnings, ...loaded.problems().map((e) => e.message)]
  expect(said).toHaveLength(3)
  expect(loaded.invalidError(id)).toBeDefined()
  expect(said[0]).toContain(`"https://evil.example\\x1b[2J"`)
  for (const text of said) {
    expect(text).not.toContain("\x1b")
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(600)
  }
})

test("a profile that fails its checks is not used, and naming it says why without its values", async () => {
  const root = tempDir()
  writeProfiles(
    root,
    { id: "vendor", origins: ["https://vendor.example.com"], headers: { Host: "PLANTED-VALUE" } },
    { id: "ok", origins: ["https://ok.example.com"], headers: { "X-Key": "v" } }
  )
  const loaded = await run(loadProfiles(root))
  expect(loaded.get("vendor")).toBeUndefined()
  expect(loaded.get("ok")).toBeDefined()
  const why = `download profile "vendor" is not valid: header Host is controlled by the downloader`
  expect(loaded.problems().map((e) => e.message)).toEqual([why])
  expect(["vendor", "ok", "missing"].map((id) => loaded.invalidError(id)?.message)).toEqual([why, undefined, undefined])
  const request = { source: "https://vendor.example.com/m.gguf", authProfile: "vendor" }
  expect((await failureOf(resolve(root, request)))?.message).toBe(why)
})

test("saving and removing a profile keeps the others as written, valid or not", async () => {
  const root = tempDir()
  writeProfiles(root, { id: "bad", origins: ["https://a.example"], headers: { Host: "x" } })
  const ids = async () => (await run(readProfiles(root))).profiles.map((p) => p.id)
  await run(saveProfile(root, { id: "good", origins: ["https://b.example"], headers: { "X-Key": "v" } }))
  expect(await ids()).toEqual(["bad", "good"])
  expect(await run(removeProfile(root, "bad"))).toBe(true)
  expect(await ids()).toEqual(["good"])
})

/** The headers a client with this profile and token sends to each URL. */
const sentTo = async (
  urls: ReadonlyArray<string>,
  options: { profile?: Profile; hfOrigins?: ReadonlyArray<string>; headers?: Record<string, string> }
) => {
  const sent: Array<Headers> = []
  const client = makeClient({
    profile: options.profile,
    hfToken: "hf_planted_token",
    hfOrigins: ["https://huggingface.co", ...(options.hfOrigins ?? [])],
    hop: async (_url, _method, headers) => {
      sent.push(headers)
      return new Response(null, { status: 204 })
    }
  })
  for (const url of urls) await client(url, { headers: options.headers ?? {}, idleMs: 10_000 })
  return sent
}

test("the token goes to Hugging Face's own hosts only, whatever the profile file names", async () => {
  const root = tempDir()
  const evil = ["https://evil.example", "https://huggingface.co.evil.example"]
  const own = "https://cas-bridge.xethub.hf.co"
  writeProfiles(root, hf(...evil, own))
  const hfOrigins = await run(hfTokenOrigins(root))
  const sent = await sentTo(
    [...evil, own, "https://huggingface.co"].map((origin) => `${origin}/f`),
    { hfOrigins }
  )
  const token = "Bearer hf_planted_token"
  expect(sent.map((headers) => headers.get("authorization"))).toEqual([null, null, token, token])
})

test("a profile never sets the downloader's own headers", async () => {
  const headers = { Range: "bytes=5-", "if-range": "planted", "X-Key": "v" }
  const profile: Profile = { id: "planted", origins: ["https://vendor.example"], headers }
  const [sent] = await sentTo(["https://vendor.example/f"], { profile, headers: { Range: "bytes=0-" } })
  expect(["range", "if-range", "x-key"].map((name) => sent!.get(name))).toEqual(["bytes=0-", null, "v"])
})

test.each(["Authorization", "authorization"])("a profile's own %s is kept over the token", async (name) => {
  const profile: Profile = {
    ...{ id: "org", origins: ["https://huggingface.co"], headers: { [name]: "Bearer profile-credential" } }
  }
  const [sent] = await sentTo(["https://huggingface.co/org/repo/resolve/main/m.gguf"], { profile })
  expect(sent!.get("authorization")).toBe("Bearer profile-credential")
})
