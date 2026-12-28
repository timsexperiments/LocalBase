// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { saveAccess } from "../../src/auth/access.ts"
import { KEY_TOKEN, MODEL_TOKEN, clients } from "../../src/connect/Connect.ts"
import { NO_AUTH_KEY } from "../../src/web/connect.ts"
import { run } from "../runtime/llmtest.ts"
import { CHAT_MODEL, OTHER_CHAT_MODEL, chatComputer, count, expectText, openApp } from "./harness.ts"

const one = await chatComputer(CHAT_MODEL)
const PAGE = "/app/connect"
const reader = (deps: object = one) => openApp({ ...deps, as: ["models:read"] })

describe("connect", () => {
  test("has every client's settings, and says which nobody has run", async () => {
    const { body } = await reader().get(PAGE)
    const all = clients({ baseURL: "http://127.0.0.1:2273/v1" })
    const notRun = all.filter((c) => !c.run).flatMap((c) => c.snippets)
    expectText(
      body,
      ["http://127.0.0.1:2273/v1", CHAT_MODEL, KEY_TOKEN, ...all.map((c) => `data-client="${c.id}"`)],
      [`hx-post="/app/connect/key"`]
    )
    expect(count(body, "data-not-run>")).toBe(notRun.length)
  })

  test("needs no key without sign-in", async () => {
    const { body } = await openApp(one).get(PAGE)
    expectText(body, ["without sign-in", NO_AUTH_KEY], [`hx-post="/app/connect/key"`, KEY_TOKEN])
  })

  test("works with no model installed", async () => {
    expectText((await reader(await chatComputer()).get(PAGE)).body, [MODEL_TOKEN, `href="/app/models/get"`])
  })

  test("takes only a model, client and address it lists", async () => {
    const app = reader(await chatComputer(CHAT_MODEL, OTHER_CHAT_MODEL))
    const chosen = await app.get(`${PAGE}?client=zed&model=${OTHER_CHAT_MODEL}`)
    expectText(chosen.body, [`data-client="zed" open`, `&#34;${OTHER_CHAT_MODEL}`])
    const foreign = await app.get(`${PAGE}?client=evil-client&model=evil-model&base=https%3A%2F%2Fevil.example%2Fv1`)
    expectText(foreign.body, [CHAT_MODEL], ["evil"])
  })

  test("says when a new key's app has called, to who may see its usage", async () => {
    const usage = { recording: true, totals: { requests: 0 } }
    const api = {
      "POST /_localbase/api-keys": { key: { id: "key_1" }, secret: "lb_x" },
      "/_localbase/usage": () => usage
    }
    const as = ["models:read", "keys:manage", "system:read"]
    const app = openApp({ ...one, as, api })
    const received = "/app/connect/received?key=key_1"
    const create = async () => (await app.post("/app/connect/key", { preset: "chat" })).body
    expectText(await create(), [`hx-get="${received}"`])
    expect((await app.get(received)).status).toBe(204)
    expect(app.api.last.path).toBe("/_localbase/usage?scope=all&range=24h&principal=key_1")
    usage.totals.requests = 1
    expectText((await app.get(received)).body, ["First request received"], ["hx-get"])

    usage.recording = false
    expectText(await create(), ["lb_x"], [received])
    usage.recording = true
    app.allow(["models:read", "keys:manage"])
    expectText(await create(), ["lb_x"], [received])
    expectText((await app.get(received)).body, [], ["First request received"])
  })

  test("offers the addresses an app could use, and chooses the page's own", async () => {
    const app = reader({ ...one, listenAddr: () => "0.0.0.0:2273" })
    await run(
      saveAccess(one.rootDir, {
        provider: {
          kind: "cloudflare-access",
          teamDomain: "team.cloudflareaccess.com",
          audience: "aud",
          registrations: []
        },
        origin: "https://gateway.example",
        permissions: []
      })
    )
    for (const [host, forwarded, chosen] of [
      ["localhost:2273", undefined, "http://127.0.0.1:2273/v1"],
      ["gateway.example", "https", "https://gateway.example/v1"],
      ["192.168.1.5:2273", undefined, "http://192.168.1.5:2273/v1"]
    ] as const) {
      const { body } = await app.get(PAGE, { Host: host, "X-Forwarded-Proto": forwarded })
      expectText(body, [`value="${chosen}" selected`, "http://127.0.0.1:2273/v1", "https://gateway.example/v1"])
    }
  })
})
