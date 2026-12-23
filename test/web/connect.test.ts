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
