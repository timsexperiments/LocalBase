// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import * as Auth from "../../src/auth/auth.ts"
import { CSRF_HEADER } from "../../src/web/csrf.ts"
import { openApp } from "./harness.ts"

const posts = openApp()
  .patterns.filter((pattern) => pattern.startsWith("POST "))
  .map((pattern) => pattern.slice("POST ".length).replace(/\{[^}]*\}/g, "x"))

describe("state-changing routes", () => {
  test("are all found", () => {
    expect(posts.length).toBeGreaterThan(30)
  })

  test.each<[string, Record<string, string | undefined>]>([
    ["no token", { [CSRF_HEADER]: undefined }],
    ["another session's token", { [CSRF_HEADER]: "0".repeat(64) }],
    ["no session cookie", { Cookie: undefined }],
    ["no UI header", { "X-Localbase-Ui": undefined }],
    ["no htmx header", { "HX-Request": undefined }],
    ["another site", { "Sec-Fetch-Site": "cross-site" }],
    ["another origin", { Origin: "https://elsewhere.example" }]
  ])("refuse a request with %s, without calling the API", async (_, forged) => {
    const app = openApp({ as: Auth.PERMISSIONS })
    for (const path of posts) expect([path, (await app.post(path, {}, forged)).status]).toEqual([path, 403])
    expect(app.api.calls).toEqual([])
  })

  test("refuse someone without the permission, without calling the API", async () => {
    const app = openApp({ as: ["sessions:read"] })
    for (const path of posts) expect([path, (await app.post(path)).status]).toEqual([path, 403])
    expect(app.api.changes).toEqual([])
  })
})

test("a page sets a strict session cookie, whose token its forms send", async () => {
  const app = openApp({ as: ["models:read", "models:manage"] })
  const page = await app.get("/app/settings")
  const cookie = page.headers.get("Set-Cookie") ?? ""
  const session = /lb_csrf=([^;]+)/.exec(cookie)?.[1] ?? ""
  for (const attribute of ["HttpOnly", "SameSite=Strict", "Path=/app"]) expect(cookie).toContain(attribute)
  expect(session.length).toBeGreaterThan(20)
  const token = app.ui.csrf.tokenFor(session)
  expect(page.body).toContain(`"X-CSRF-Token": "${token}"`)
  const own = { Cookie: `lb_csrf=${session}`, [CSRF_HEADER]: token }
  expect((await app.post("/app/settings/hf-token", { action: "clear" }, own)).status).toBe(200)
  expect(app.api.sent).toEqual([{ action: "clear" }])
})

test.each([
  ["an unknown page", ["models:read"], "/app/nope", 404],
  ["a page someone may not open", ["inference:chat"], "/app/models", 403],
  ["connect without the permission", ["inference:chat"], "/app/connect", 403],
  ["the admin page without either permission", ["models:read"], "/app/admin", 403],
  ["any page for someone with no permissions", [], "/app/chat", 403],
  ["an unknown page for someone with no permissions", [], "/app/nope", 403]
])("%s is an HTML page", async (_, as, path, status) => {
  const answer = await openApp({ as }).get(path)
  expect([answer.status, answer.headers.get("Content-Type")]).toEqual([status, "text/html; charset=utf-8"])
  expect(answer.body.includes('class="tabbar"')).toBe(as.length > 0)
})

test("signed out, a page shows sign-in and nothing of the app", async () => {
  const app = openApp({ as: [] })
  app.signOut()
  for (const path of ["/app/models", "/app/connect"]) {
    const answer = await app.get(path)
    expect([path, answer.status]).toEqual([path, 303])
    expect(answer.body).not.toContain("sidebar")
  }
})
