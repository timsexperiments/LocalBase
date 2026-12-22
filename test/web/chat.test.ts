// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type * as Auth from "../../src/auth/auth.ts"
import { Result } from "effect"
import { Templates } from "../../src/web/template/templates.ts"
import { answer, get, plainUI } from "./harness.ts"

const as = (who: { p: Auth.Principal }) => plainUI({ signInEnabled: true, principal: () => Effect.succeed(who.p) })
const someone = (...permissions: Array<string>) => ({
  p: { kind: "browser-session", id: "u", name: "", permissions } as Auth.Principal
})

describe("chat", () => {
  test("opens chat from the app's root", async () => {
    const u = plainUI({ noAuth: true })
    for (const p of ["/", "/app"]) {
      const w = await get(u, p)
      expect([p, w.status, w.headers.get("Location")]).toEqual([p, 302, "/app/chat"])
    }
  })

  test("points to Models when no model is ready", async () => {
    const body = (await get(plainUI({ noAuth: true }), "/app/chat")).body
    for (const want of [
      `role="log"`,
      `aria-live="off"`,
      `id="chat-status" role="status"`,
      "You need a model first",
      `href="/app/models"`,
      `id="chat-models">[]</script>`,
      "js/chat.js",
      "interactive-widget=resizes-content",
      `hx-boost="false"`,
      `id="chat-input" rows="1"`,
      `Message" autocomplete="off" disabled`
    ])
      expect(body).toContain(want)
    expect(body).not.toContain("maximum-scale")
    expect(body).not.toContain("user-scalable")
  })

  test("needs the chat permission", async () => {
    const who = someone("models:read")
    const u = as(who)
    const w = await get(u, "/app/chat")
    expect(w.status).toBe(200)
    expect(w.body).toContain("This account can’t chat")
    who.p = { ...who.p, permissions: ["inference:chat"] }
    expect((await get(u, "/app/chat")).status).toBe(403)
  })

  test("a model name can't end the script block its JSON sits in", () => {
    const t = new Templates([{ name: "t", text: `<script type="application/json">{{.}}</script>` }])
    const out = Result.getOrThrow(t.render("t", [{ id: "x", name: "</script><script>alert(1)</script>" }]))
    expect(out.split("</script>")).toHaveLength(2)
  })

  test("offers to keep or clear saved chats", async () => {
    const body = (await get(plainUI({ noAuth: true }), "/app/settings")).body
    for (const want of [
      "Save text history on this device",
      "Saved chats stay on this device after you sign out; others using this browser can see their names in its history.",
      "Turning this off removes them.",
      "More about saved chats",
      "Use Clear saved chats on this device to remove them.",
      "Clear saved chats on this device",
      "js/settings.js",
      `aria-current="page"`
    ])
      expect(body).toContain(want)
  })

  test("offers dictation only with the transcription permission", async () => {
    const who = someone("models:read", "inference:chat")
    const u = as(who)
    let body = (await get(u, "/app/chat")).body
    expect(body).not.toContain("data-dictate ")
    expect(body).toContain(`aria-label="Attach files"`)
    who.p = { ...who.p, permissions: [...who.p.permissions, "inference:transcription"] }
    body = (await get(u, "/app/chat")).body
    expect(body).toContain(`data-dictate data-model=""`)
    expect(body).toContain(`aria-label="Dictate message"`)
  })

  test("tells the script which tools the person may use", async () => {
    const body = (await get(as(someone("models:read", "inference:chat", "inference:speech")), "/app/chat")).body
    expect(body).toContain(`id="chat-permissions">["inference:speech"]</script>`)
    expect(body).toContain(`aria-label="Generation controls"`)
  })
})

describe("strip", () => {
  test("refreshes without a memory reading, logging no error", async () => {
    const before = process.env.LOCALBASE_COMPUTER_NAME
    process.env.LOCALBASE_COMPUTER_NAME = "Mac Studio"
    const logs: Array<string> = []
    try {
      const who = someone("models:read")
      const u = plainUI({
        signInEnabled: true,
        principal: () => Effect.succeed(who.p),
        call: () => Effect.succeed(answer(503, `{"error":{"message":"not now"}}`)),
        log: (level) => logs.push(level)
      })
      const w = await get(u, "/app/strip")
      expect(w.status).toBe(200)
      for (const want of [`id="memory-strip"`, "Memory reading unavailable", "Mac Studio"])
        expect(w.body).toContain(want)
      expect(logs).not.toContain("error")
    } finally {
      if (before === undefined) delete process.env.LOCALBASE_COMPUTER_NAME
      else process.env.LOCALBASE_COMPUTER_NAME = before
    }
  })
})
