// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What Connect hands out works: its curl snippet, run by a real shell, gets a real answer. */
import { expect, test } from "bun:test"
import { clients, find, type Target } from "../../../src/connect/Connect.ts"
import { CHAT_MODEL, newGateway } from "../gatewaytest.ts"

test.skipIf(Bun.which("curl") === null)(
  "Connect's snippets work against the gateway",
  async () => {
    const g = await newGateway({ fake: true })
    const key = await g.key("inference:chat", "models:read")
    expect((await g.chat("hi", {}, { token: key })).status).toBe(200)
    const target: Target = { baseURL: g.url + "/v1", model: CHAT_MODEL, key }
    const curl = async (t: Target) => {
      const script = find("curl", t)!
        .snippets.map((s) => s.text)
        .join("\n")
      const env = { PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin" }
      const p = Bun.spawn(["sh", "-c", script], { env, stdout: "pipe", stderr: "ignore" })
      return new Response(p.stdout).text()
    }
    const reply = await curl(target)
    expect(JSON.parse(reply.slice(reply.indexOf("{")))).toMatchObject({ object: "chat.completion" })
    expect(await curl({ baseURL: target.baseURL, model: CHAT_MODEL })).toContain("invalid_api_key")
    for (const c of clients(target))
      expect([c.id, c.snippets.some((s) => s.text.includes(target.baseURL))]).toEqual([c.id, true])
  },
  30_000
)
