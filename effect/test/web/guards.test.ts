// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Every route that changes something refuses without the permission and without the CSRF token. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as Auth from "../../src/auth/auth.ts"
import { CSRF_COOKIE, CSRF_HEADER } from "../../src/web/csrf.ts"
import { FakeAPI, get, plainUI, wrap } from "./harness.ts"

const person = (permissions: ReadonlyArray<string>): Auth.Principal => ({
  kind: "browser-session",
  id: "someone",
  name: "",
  permissions: [...permissions]
})

const posts = plainUI({ noAuth: true })
  .patterns.filter((pattern) => pattern.startsWith("POST "))
  .map((pattern) => pattern.slice("POST ".length).replace(/\{[^}]*\}/g, "x"))

const setup = (permissions: ReadonlyArray<string>) => {
  const api = new FakeAPI()
  const web = plainUI({
    signInEnabled: true,
    principal: () => Effect.succeed(person(permissions)),
    call: wrap(api.call)
  })
  const session = "a-session-cookie-0123456789abcdefghij"
  const good = {
    "Content-Type": "application/x-www-form-urlencoded",
    Cookie: `${CSRF_COOKIE}=${session}`,
    [CSRF_HEADER]: web.ui.csrf.tokenFor(session),
    "HX-Request": "true",
    "X-Localbase-Ui": "1",
    "Sec-Fetch-Site": "same-origin"
  }
  const post = async (path: string, headers: Record<string, string>) => {
    const request = { method: "POST", url: path, host: "127.0.0.1:2273", headers: new Headers(headers) }
    return (await Effect.runPromise(web.handle(request))).status
  }
  return { api, good, post }
}

/** A request's headers with one of the CSRF defences missing or wrong. */
const forged: ReadonlyArray<readonly [string, (h: Record<string, string>) => void]> = [
  ["no token", (h) => delete h[CSRF_HEADER]],
  ["another session's token", (h) => (h[CSRF_HEADER] = "0".repeat(64))],
  ["no session cookie", (h) => delete h["Cookie"]],
  ["no UI header", (h) => delete h["X-Localbase-Ui"]],
  ["not htmx", (h) => delete h["HX-Request"]],
  ["another site", (h) => (h["Sec-Fetch-Site"] = "cross-site")],
  ["another origin", (h) => (h["Origin"] = "https://elsewhere.example")]
]

describe("state-changing routes", () => {
  test("are all found", () => {
    expect(posts.length).toBeGreaterThan(30)
  })

  test.each(forged)("refuse a request with %s, without calling the API", async (_, forge) => {
    const { api, good, post } = setup(Auth.PERMISSIONS)
    const headers: Record<string, string> = { ...good }
    forge(headers)
    for (const path of posts) expect([path, await post(path, headers)]).toEqual([path, 403])
    expect(api.calls).toEqual([])
  })

  test("refuse someone without the permission, without calling the API", async () => {
    const { api, good, post } = setup(["sessions:read"])
    for (const path of posts) expect([path, await post(path, good)]).toEqual([path, 403])
    expect(api.calls.filter((call) => !call.startsWith("GET "))).toEqual([])
  })
})

test.each([
  ["an unknown page", ["models:read"], "/app/nope", 404],
  ["a page someone may not open", ["inference:chat"], "/app/models", 403],
  ["the admin page without either permission", ["models:read"], "/app/admin", 403],
  ["any page for someone with no permissions", [], "/app/chat", 403]
])("%s is an HTML page", async (_, permissions, path, status) => {
  const web = plainUI({ signInEnabled: true, principal: () => Effect.succeed(person(permissions)) })
  const answer = await get(web, path)
  expect(answer.status).toBe(status)
  expect(answer.headers.get("content-type")).toBe("text/html; charset=utf-8")
})
