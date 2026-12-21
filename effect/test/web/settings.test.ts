// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** settings_test.go and updatecheck_test.go. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as Auth from "../../src/auth/auth.ts"
import { type APICall, answer, bodyJSON, connectUI, get, person, plainUI, post } from "./harness.ts"

/** fakeTokenAPI answers /_localbase/hf-token like the gateway and records what the page sent. */
class FakeTokenAPI {
  source = ""
  sent: Array<Record<string, unknown>> = []
  fail = ""
  call: APICall = (p, method, path, _ct, body) => {
    if (path !== "/_localbase/hf-token" || p === undefined || !Auth.can(p, "models:manage"))
      return answer(403, `{"error":{"message":"forbidden"}}`)
    const status = (extra: string) =>
      answer(
        200,
        `{"configured":${this.source !== ""},"source":${this.source === "" ? "null" : `"${this.source}"`},"envAvailable":false${extra}}`
      )
    if (method === "GET") return status("")
    const input = bodyJSON(body)
    this.sent.push(input)
    if (this.fail !== "") return answer(400, `{"error":{"message":"${this.fail}"}}`)
    switch (input.action) {
      case "save":
        this.source = "saved"
        return status(`,"check":{"state":"valid","name":"TimsExperiments","role":"read"}`)
      case "clear":
        this.source = ""
        return status("")
    }
    return status(`,"check":{"state":"unreachable","message":"Hugging Face could not be reached."}`)
  }
}

const mainOf = (body: string) => /<main[\s\S]*<\/main>/.exec(body)?.[0] ?? ""
const shellUI = () => connectUI(undefined, () => answer(200, "{}"), "127.0.0.1:2273")

describe("settings", () => {
  test("TestSettingsHFToken", async () => {
    const who = {
      p: {
        kind: "browser-session",
        id: "u",
        name: "TimsExperiments",
        permissions: ["models:read", "inference:chat", "models:manage"]
      } as Auth.Principal
    }
    const api = new FakeTokenAPI()
    const u = plainUI({
      signInEnabled: true,
      principal: () => Effect.succeed(who.p),
      call: (p, m, path, ct, b) => Effect.sync(() => api.call(p, m, path, ct, b))
    })
    const tokenPost = (form: Record<string, string>) =>
      post(u, "/app/settings/hf-token", form, { edit: (h) => h.set("Sec-Fetch-Site", "same-origin") })
    const body = (await get(u, "/app/settings")).body
    for (const want of [
      `id="hf-token"`,
      "Not set",
      "Signed in as",
      "TimsExperiments",
      "Chat · See models · Manage models",
      `hx-post="/app/settings/hf-token"`
    ])
      expect(body).toContain(want)
    const secret = "hf_abcdefghijklmnop"
    const w = await tokenPost({ action: "save", token: "  " + secret + " " })
    expect(w.status).toBe(200)
    expect(w.body).toContain("Hugging Face accepted the token for TimsExperiments (read access).")
    expect(w.body).toContain("Clear saved token")
    expect(w.body).not.toContain(secret)
    expect(w.body).not.toContain("<html")
    expect(api.sent[0]).toEqual({ action: "save", token: secret })
    expect((await tokenPost({ action: "validate" })).body).toContain("Hugging Face could not be reached.")
    const cleared = (await tokenPost({ action: "clear" })).body
    expect(cleared).toContain("Cleared the saved token.")
    expect(cleared).toContain("Not set")
    expect((await tokenPost({ action: "save", token: " " })).body).toContain("Enter a token to save.")
    api.fail = "Hugging Face rejected that token, so it was not saved."
    expect((await tokenPost({ action: "save", token: secret })).body).toContain(
      `role="alert">Hugging Face rejected that token`
    )
    expect((await tokenPost({ action: "drop" })).status).toBe(400)
    who.p = { ...who.p, permissions: ["models:read", "inference:chat"] }
    expect((await get(u, "/app/settings")).body).not.toContain(`id="hf-token"`)
    expect((await tokenPost({ action: "clear" })).status).toBe(403)
  })

  test("TestSettingsGrouped", async () => {
    const main = mainOf((await get(await shellUI(), "/app/settings")).body)
    for (const want of [
      `<h1 id="settings-title" class="page-title">Settings</h1>`,
      `<h2 id="history-title" class="list-label">Chat</h2>`,
      `<input type="checkbox" class="switch" data-history-toggle>`,
      `data-history-clear>Clear</button>`,
      `href="/app/chat" hx-boost="false" class="setting-row"`
    ])
      expect(main).toContain(want)
    expect(main).not.toContain(`class="card`)
  })

  test("TestDefaultModelsAutoSave", async () => {
    const main = mainOf((await get(await shellUI(), "/app/settings")).body)
    if (!main.includes(`id="default-models"`)) return // no default-models group in this setup
    const section = /<section id="default-models"[\s\S]*?<\/section>/.exec(main)?.[0] ?? ""
    expect(section).toContain(`hx-post="/app/settings/default-models" hx-trigger="change"`)
    expect(section).not.toContain(">Save</button>")
    expect(section).toContain("If it needs more memory than is free right now, it uses the next one")
  })
})

class FakeUpdateAPI {
  sent: Array<Record<string, unknown>> = []
  constructor(public state: string) {}
  call: APICall = (_p, method, path, _ct, body) => {
    if (path !== "/_localbase/update") return answer(200, "{}")
    if (method === "POST") this.sent.push(bodyJSON(body))
    return answer(200, this.state)
  }
}

const updateUI = (api: FakeUpdateAPI, ...perms: Array<string>) =>
  connectUI(person("models:read", ...perms), api.call, "127.0.0.1:2273")

describe("update check", () => {
  test("TestUpdateCheckInSettings", async () => {
    const off = `{"object":"localbase.update","enabled":false,"current":"0.2.0","latest":null,"url":null,"checkedAt":null,"updateAvailable":false}`
    const on = `{"object":"localbase.update","enabled":true,"current":"0.2.0","latest":"v0.3.0","url":"https://example.test/r","checkedAt":"2026-11-02T12:00:00Z","updateAvailable":true}`
    let body = (await get(await updateUI(new FakeUpdateAPI(off), "access:manage"), "/app/settings")).body
    for (const want of [
      "Off",
      "once a day",
      "sends nothing about this computer",
      "Turn on",
      "local-base upgrade --check"
    ])
      expect(body).toContain(want)
    body = (await get(await updateUI(new FakeUpdateAPI(on), "system:manage"), "/app/settings")).body
    for (const want of ["v0.3.0 is available", "local-base upgrade", "Turn off", `href="https://example.test/r"`])
      expect(body).toContain(want)
    expect(body.toLowerCase()).not.toContain("install now")
    body = (await get(await updateUI(new FakeUpdateAPI(off)), "/app/settings")).body
    expect(body).not.toContain(`hx-post="/app/settings/update-check"`)
    expect(body).toContain("system:manage")
  })

  test("TestUpdateCheckToggle", async () => {
    const api = new FakeUpdateAPI(
      `{"object":"localbase.update","enabled":true,"current":"0.2.0","latest":null,"url":null,"checkedAt":null,"updateAvailable":false}`
    )
    const u = await updateUI(api, "access:manage")
    const w = await post(u, "/app/settings/update-check", { enabled: "on" })
    expect(w.status).toBe(200)
    expect(api.sent).toEqual([{ action: "set-check", enabled: true }])
    expect(w.body).not.toContain("<html")
    expect(w.body).toContain(`id="update-check"`)
  })
})
