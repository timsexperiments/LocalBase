// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Cloned voices: made with consent, and heard only by who manages them. */
import { expect, test } from "bun:test"
import { CONSENT_STATEMENT } from "../../../src/voices/voices.ts"
import { type Answer, answer, newGateway } from "../gatewaytest.ts"
import { pcm16WAV } from "../server/media.ts"
import { outcome } from "./admin.ts"

const VOICES = "/_localbase/voices"

/** Four seconds of noise. */
const recording = () => {
  let x = 12345
  const samples = Int16Array.from({ length: 4 * 24_000 }, () => {
    x = (x * 1103515245 + 12345) >>> 0
    return ((x >>> 16) & 0x3fff) - 0x2000
  })
  return new Blob([pcm16WAV(24_000, new Uint8Array(samples.buffer))])
}
const form = (parts: Record<string, string | Blob>) => {
  const f = new FormData()
  for (const [name, value] of Object.entries(parts)) f.append(name, value)
  return f
}

test("a voice is made, read, renamed, replayed and removed", async () => {
  const g = await newGateway({ whole: true })
  const { id: keyId, raw: token } = await g.apiKey(["models:manage", "models:read"])
  const reader = await g.key("models:read")
  const list = (await g.send("GET", VOICES, { token })).json
  expect(list).toEqual({
    canManage: true,
    consentStatement: CONSENT_STATEMENT,
    data: [],
    limits: { maxSeconds: 30, maxUploadBytes: 12582912, maxVoices: 32, minSeconds: 3 },
    object: "list"
  })
  const made = await g.post(VOICES, form({ name: "Narrator", consent: "true", audio: recording() }), token)
  expect([outcome(made), made.json.name, made.json.createdBy]).toEqual(["201", "Narrator", `api-key:${keyId}`])
  expect(g.logs.events("voices.created").length).toBe(1)
  expect(g.logged()).not.toContain("Narrator")
  const voice = `${VOICES}/${made.json.id}`
  const seen = await g.send("GET", voice, { token: reader })
  expect([outcome(seen), "createdBy" in seen.json]).toEqual(["200", false])
  expect(outcome(await g.send("GET", `${voice}/audio`, { token: reader }))).toBe("403 insufficient_permissions")
  const audio = await answer(await g.fetch(`${voice}/audio`, { token }))
  expect([audio.status, audio.headers.get("content-type"), audio.headers.get("x-content-type-options")]).toEqual([
    200,
    "audio/wav",
    "nosniff"
  ])
  const rename = (body: object | string) => g.send("PATCH", voice, { token, body })
  expect((await rename({ name: "Storyteller" })).json.name).toBe("Storyteller")
  for (const [body, message] of [
    [[], "Invalid input: expected object, received array"],
    [{}, "Invalid input: expected string, received undefined"],
    [{ name: null }, "Invalid input: expected string, received null"],
    [{ name: "Ok", b: 1, a: 2 }, `Unrecognized keys: "b", "a"`],
    [{ name: "default" }, "That name belongs to a built-in voice."]
  ] as const)
    expect((await rename(body)).error).toMatchObject({ code: "invalid_voice_name", message })
  expect([(await rename("nope")).status, (await rename({ name: "x".repeat(1100) })).status]).toEqual([400, 413])
  expect((await g.send("DELETE", voice, { token })).json).toMatchObject({ deleted: true, id: made.json.id })
  expect(outcome(await g.send("GET", voice, { token }))).toBe("404 voice_not_found")
})

test("a voice needs a name, a recording and consent", async () => {
  const g = await newGateway({ whole: true })
  const token = await g.key("models:manage", "models:read")
  const refused = async (body: FormData | object) => {
    const a: Answer = await g.post(VOICES, body, token)
    return [outcome(a), a.error.param ?? null]
  }
  expect(await refused({ name: "N" })).toEqual(["415 unsupported_media_type", null])
  expect(await refused(form({ audio: recording() }))).toEqual(["400 invalid_voice_name", "name"])
  expect(await refused(form({ name: "N" }))).toEqual(["400 unsupported_audio_format", "audio"])
  expect(await refused(form({ name: "N", audio: recording() }))).toEqual(["400 consent_required", "consent"])
  for (const path of ["/nope", "/voice-000000000000/x"])
    expect(outcome(await g.send("GET", VOICES + path, { token }))).toBe("404 route_disabled")
  const off = await newGateway()
  expect((await off.send("GET", VOICES, { token: await off.key("models:read") })).status).toBe(501)
})
