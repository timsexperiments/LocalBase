// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { USAGE_NOTE_LINE } from "../../src/web/usage.ts"
import { type APICall, answer, bodyJSON, connectUI, get, person, post, sameJSON } from "./harness.ts"

const usageReply = `{"object":"localbase.usage","scope":"self","range":{"from":"2026-10-26T00:00:00Z","to":"2026-11-02T23:00:00Z","step":"hour"},
 "recording":true,"retentionDays":30,
 "totals":{"requests":1240,"failed":3,"refused":12,"cancelled":7,"errorRate":0.0121,"inputTokens":91234,"outputTokens":40112,"requestsWithTokens":1190,
  "latencyMs":{"p50":420,"p95":2800,"p99":9100,"approximate":true},"queueWaitMsAvg":12},
 "groups":[{"principal":{"kind":"api-key","id":"key_a","name":"my editor"},"requests":800,"failed":1,"refused":2,"cancelled":3,"errorRate":0.0038,"inputTokens":6,"outputTokens":3,"requestsWithTokens":800,
   "latencyMs":{"p50":400,"p95":2500,"p99":8000,"approximate":true},"queueWaitMsAvg":9},
  {"principal":{"kind":"browser","id":"browser:0123456789abcdef"},"requests":10,"failed":0,"refused":0,"cancelled":0,"errorRate":0,"inputTokens":0,"outputTokens":0,"requestsWithTokens":0,
   "latencyMs":{"p50":null,"p95":null,"p99":null,"approximate":true},"queueWaitMsAvg":0},
  {"model":"","requests":5,"failed":0,"refused":5,"cancelled":0,"errorRate":1,"inputTokens":0,"outputTokens":0,"requestsWithTokens":0,
   "latencyMs":{"p50":1,"p95":1,"p99":1,"approximate":true},"queueWaitMsAvg":0}],
 "series":[]}`

/** fakeUsageAPI answers /_localbase/usage and records what the page asked. */
class FakeUsageAPI {
  reads: Array<string> = []
  sent: Array<Record<string, unknown>> = []
  constructor(
    public reply = usageReply,
    public fail = ""
  ) {}
  call: APICall = (_p, method, path, _ct, body) => {
    if (!path.startsWith("/_localbase/usage")) return answer(200, "{}")
    if (method === "GET") {
      this.reads.push(path)
      return answer(200, this.reply)
    }
    this.sent.push(bodyJSON(body))
    if (this.fail !== "") return answer(403, `{"error":{"message":"${this.fail}"}}`)
    return answer(200, "{}")
  }
}

const usageUI = (api: FakeUsageAPI, ...perms: Array<string>) =>
  connectUI(person("models:read", ...perms), api.call, "127.0.0.1:2273")

describe("usage page", () => {
  test("shows usage totals", async () => {
    const api = new FakeUsageAPI()
    const u = await usageUI(api)
    const w = await get(u, "/app/usage")
    expect(w.status).toBe(200)
    for (const want of [
      USAGE_NOTE_LINE,
      "1,240",
      "15 (1.2%)",
      "~420 ms",
      "~2.8 s",
      "~9.1 s",
      "91,234",
      "40,112",
      "1,190 requests that reported them",
      "kept for 30 days",
      "my editor",
      "Signed-in person 01234567",
      "No model named",
      `href="/app/connect"`
    ])
      expect(w.body).toContain(want)
    expect(api.reads.length).toBe(1)
    expect(api.reads[0]).toContain("scope=self")
    expect(api.reads[0]).toContain("range=7d")
    expect(w.body).not.toContain("Everything")
    expect(w.body).not.toContain(`hx-post="/app/usage/change"`)
    for (const want of ["data-usage-cannot-clear", "system:manage", "access:manage", "local-base usage clear"])
      expect(w.body).toContain(want)
  })

  test("says what usage is on every state of the page", async () => {
    const empty = usageReply
      .replace(`"requests":1240`, `"requests":0`)
      .replace(`"requestsWithTokens":1190`, `"requestsWithTokens":0`)
    const off = usageReply.replace(`"recording":true`, `"recording":false`)
    for (const reply of [usageReply, empty, off, "not json"]) {
      const w = await get(await usageUI(new FakeUsageAPI(reply)), "/app/usage")
      expect(w.body).toContain(USAGE_NOTE_LINE)
    }
    expect(USAGE_NOTE_LINE).toBe(
      "Counts only, stored on this computer, never prompts or replies; turn off or clear any time"
    )
    expect((await get(await usageUI(new FakeUsageAPI(off)), "/app/usage")).body).toContain("Recording is off")
    expect((await get(await usageUI(new FakeUsageAPI(empty)), "/app/usage")).body).toContain(
      "No requests in this period"
    )
    expect((await get(await usageUI(new FakeUsageAPI("not json")), "/app/usage")).body).toContain("Usage unavailable")
  })

  test("shows only what the person's permissions allow", async () => {
    for (const perm of ["models:manage", "system:read"]) {
      const api = new FakeUsageAPI()
      const u = await usageUI(api, perm)
      const w = await get(u, "/app/usage?scope=all&group=principal&range=30d")
      expect(w.body).toContain("Everything")
      expect(w.body).toContain(">Who<")
      const last = api.reads[api.reads.length - 1] ?? ""
      expect(last).toContain("scope=all")
      expect(last).toContain("group=principal")
      expect(last).toContain("range=30d")
    }
    const api = new FakeUsageAPI()
    await get(await usageUI(api), "/app/usage?scope=all&group=principal&range=99y")
    const last = api.reads[0] ?? ""
    expect(last).toContain("scope=self")
    expect(last).not.toContain("principal")
    expect(last).not.toContain("99y")
  })

  test("clears, keeps and records usage", async () => {
    for (const perm of ["system:manage", "access:manage"]) {
      const api = new FakeUsageAPI()
      const u = await usageUI(api, perm)
      const page = await get(u, "/app/usage")
      for (const want of [`hx-post="/app/usage/change"`, "Clear all totals", "Turn recording off", `name="days"`])
        expect(page.body).toContain(want)
      expect(page.body).not.toContain("data-usage-cannot-clear")
      const cases: Record<string, unknown> = {
        "action=clear": { action: "clear" },
        "action=retention&days=7": { action: "set-retention", days: 7 },
        "action=recording&enabled=off": { action: "set-recording", enabled: false },
        "action=recording&enabled=on": { action: "set-recording", enabled: true }
      }
      for (const [form, want] of Object.entries(cases)) {
        api.sent = []
        const w = await post(u, "/app/usage/change", new URLSearchParams(form))
        expect(w.status).toBe(200)
        expect(api.sent.length).toBe(1)
        expect(sameJSON(api.sent[0], want)).toBe(true)
        expect(w.body).not.toContain("<html")
        expect(w.body).toContain(`id="usage-body"`)
      }
    }
    let api = new FakeUsageAPI(usageReply, "Forbidden: The credential lacks the required permission.")
    let u = await usageUI(api, "system:manage")
    expect((await post(u, "/app/usage/change", { action: "clear" })).body).toContain("lacks the required permission")
    api = new FakeUsageAPI()
    u = await usageUI(api, "system:manage")
    const w = await post(u, "/app/usage/change", { action: "retention", days: "soon" })
    expect(api.sent.length).toBe(0)
    expect(w.body).toContain("whole number")
    expect((await post(u, "/app/usage/change", { action: "nope" })).status).toBe(400)
    api.sent = []
    expect((await post(u, "/app/usage/change", { action: "clear" }, { csrf: false })).status).toBe(403)
    expect(api.sent.length).toBe(0)
  })

  test("links to usage", async () => {
    const settings = await get(await usageUI(new FakeUsageAPI()), "/app/settings")
    expect(settings.body).toContain(`href="/app/usage"`)
    expect(settings.body).toContain("Your usage")
    const admin = await get(await usageUI(new FakeUsageAPI(), "keys:read", "keys:manage"), "/app/admin")
    expect(admin.body).toContain(`href="/app/usage"`)
  })
})
