// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Secrets a page handles: shown to one person once, or never. */
import { expect, test } from "bun:test"
import { expectText, openApp, chatComputer, CHAT_MODEL, person } from "./harness.ts"
import { KEY_TOKEN } from "../../src/connect/Connect.ts"
import { ownerOf, results } from "../../src/web/lab.ts"
import { Req } from "../../src/web/http.ts"

const SECRET = "lb_new_key_secret_0123456789"

test.each([
  ["admin", "/app/admin/keys", { action: "create", name: "ci", scopes: "models:read" }, "/app/admin?section=keys"],
  ["connect", "/app/connect/key", { preset: "chat" }, "/app/connect"]
])("%s shows a new key's secret once, and lets nothing keep it", async (_, post, form, page) => {
  const app = openApp({
    ...(await chatComputer(CHAT_MODEL)),
    as: ["models:read", "keys:read", "keys:manage"],
    api: {
      "POST /_localbase/api-keys": { key: { id: "key_1" }, secret: SECRET },
      "GET /_localbase/api-keys": { keys: [] }
    }
  })
  const made = await app.post(post, form)
  expectText(made.body, [SECRET], [KEY_TOKEN])
  expect(made.headers.get("Cache-Control")).toBe("no-store")
  expect(JSON.stringify([...made.headers])).not.toContain(SECRET)
  expectText((await app.get(page)).body, [], [SECRET])
})

test.each(["save", "validate"])("a Hugging Face token is never in the answer to %s", async (action) => {
  const token = "hf_abcdefghijklmnop"
  const app = openApp({ api: { "/_localbase/hf-token": { configured: true, source: "saved" } } })
  const answer = await app.post("/app/settings/hf-token", { action, token })
  expectText(answer.body + (await app.get("/app/settings")).body, [], [token])
})

test("a result opens only for the person it was made for", async () => {
  const app = openApp({ as: ["models:read"] })
  const request = (id: string) => {
    const r = new Req({ method: "GET", url: "/", host: "127.0.0.1", headers: new Headers() })
    r.principal = { ...person([]), id }
    return ownerOf(app.ui, r)
  }
  const mine = results(app.ui).put(request("u"), "image/png", new Uint8Array([1]))
  const theirs = results(app.ui).put(request("someone-else"), "image/png", new Uint8Array([1]))
  expect((await app.get(`/app/lab/results/${mine}`)).status).toBe(200)
  expect((await app.get(`/app/lab/results/${theirs}`)).status).toBe(404)
})
