// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** chat_test.go and strip_test.go. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type * as Auth from "../../src/auth/auth.ts"
import { goJSON } from "../../src/web/core.ts"
import { Templates } from "../../src/web/template/exec.ts"
import { JS } from "../../src/web/template/values.ts"
import { answer, get, plainUI } from "./harness.ts"

const as = (who: { p: Auth.Principal }) => plainUI({ signInEnabled: true, principal: () => Effect.succeed(who.p) })
const someone = (...permissions: Array<string>) => ({
  p: { kind: "browser-session", id: "u", name: "", permissions } as Auth.Principal
})

describe("chat", () => {
  test("TestAppOpensChat", async () => {
    const u = plainUI({ noAuth: true })
    for (const p of ["/", "/app"]) {
      const w = await get(u, p)
      expect([p, w.status, w.headers.get("Location")]).toEqual([p, 302, "/app/chat"])
    }
  })

  test("TestChatWithoutReadyModel", async () => {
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

  test("TestChatWithoutPermission", async () => {
    const who = someone("models:read")
    const u = as(who)
    const w = await get(u, "/app/chat")
    expect(w.status).toBe(200)
    expect(w.body).toContain("This account can’t chat")
    who.p = { ...who.p, permissions: ["inference:chat"] }
    expect((await get(u, "/app/chat")).status).toBe(403)
  })

  test("TestChatModelsJSONIsInert", () => {
    const b = goJSON([{ id: "x", name: "</script><script>alert(1)</script>" }])
    const t = new Templates([{ name: "t", text: `<script type="application/json">{{.}}</script>` }], {})
    const out = t.execute("t", JS(b))
    expect(out.ok).toBe(true)
    expect(out.ok ? out.out.split("</script>").length - 1 : -1).toBe(1)
  })

  test("TestSettingsPage", async () => {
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

  test("TestChatDictationNeedsTranscription", async () => {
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

  test("TestChatToolPermissions", async () => {
    const body = (await get(as(someone("models:read", "inference:chat", "inference:speech")), "/app/chat")).body
    expect(body).toContain(`id="chat-permissions">["inference:speech"]</script>`)
    expect(body).toContain(`aria-label="Generation controls"`)
  })
})

describe("strip", () => {
  test("TestStripRefreshWhenTheHostCantBeRead", async () => {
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
