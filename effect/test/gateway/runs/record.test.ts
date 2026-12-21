// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The checkpoint files (internal/gateway/runs/store.go): written as Go's json.Marshal writes a
 * runRecord, and the files Go writes read back, so either build restarts on the other's runs.
 */
import { afterEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { decodeRecord, encodeRecord, type RunRecord } from "../../../src/gateway/runs/record.ts"
import { emptyOutput } from "../../../src/gateway/runs/output.ts"
import { closeAll, flushed, newRunHarness, tempDir } from "./harness.ts"

afterEach(closeAll)

const ID = "run_0123456789abcdef0123456789abcdef"

describe("checkpoints", () => {
  test("a record is written as Go writes it", () => {
    const rec: RunRecord = {
      id: ID,
      object: "localbase.run",
      owner: "local",
      target: "/v1/chat/completions",
      label: "Chat",
      model: "m<1>",
      status: "failed",
      reason: "memory_limit",
      error: { type: "server_error", code: "x", heldBytes: 5 },
      requestId: "",
      createdAt: Date.UTC(2026, 11, 14, 10, 0, 0, 120),
      startedAt: Date.UTC(2026, 11, 14, 10, 0, 1),
      endedAt: undefined,
      expiresAt: Date.UTC(2026, 11, 14, 10, 30, 0, 5),
      events: 0
    }
    const out = emptyOutput()
    out.content = "a & b"
    out.toolCalls.push({ type: "function", id: "c1", function: { name: "f", arguments: "{}" } })
    out.usage = { total_tokens: 3, prompt_tokens: 1 }
    expect(encodeRecord(rec, out)).toBe(
      `{"id":"${ID}","object":"localbase.run","owner":"local","target":"/v1/chat/completions","label":"Chat",` +
        `"model":"m\\u003c1\\u003e","status":"failed","reason":"memory_limit",` +
        `"error":{"code":"x","heldBytes":5,"type":"server_error"},"createdAt":"2026-12-14T10:00:00.12Z",` +
        `"startedAt":"2026-12-14T10:00:01Z","endedAt":null,"expiresAt":"2026-12-14T10:30:00.005Z",` +
        `"output":{"content":"a \\u0026 b","toolCalls":[{"function":{"arguments":"{}","name":"f"},"id":"c1","type":"function"}],` +
        `"usage":{"prompt_tokens":1,"total_tokens":3}}}`
    )
  })

  test("what Go's json.Unmarshal refuses is refused", () => {
    expect(decodeRecord("x")).toBeUndefined()
    expect(decodeRecord(`[]`)).toBeUndefined()
    expect(decodeRecord(`{"id":5}`)).toBeUndefined()
    expect(decodeRecord(`{"id":"a","createdAt":"yesterday"}`)).toBeUndefined()
    expect(decodeRecord(`{"id":"a","error":"no"}`)).toBeUndefined()
    expect(decodeRecord(`{"id":"a","events":1.5}`)).toBeUndefined()
    expect(decodeRecord(`{"id":"a","output":{"content":5}}`)).toBeUndefined()
    const ok = decodeRecord(`{"id":"a","createdAt":null,"startedAt":null,"output":null}`)
    expect(ok?.record.id).toBe("a")
    expect(ok?.record.startedAt).toBeUndefined()
  })

  // A run Go checkpointed (nanoseconds, the local zone) is read back by this build after a restart.
  test("Go's checkpoints are read back", async () => {
    const dir = join(tempDir(), "runs")
    fs.mkdirSync(dir, { mode: 0o700 })
    const future = new Date(Date.now() + 3600_000).toISOString().replace("Z", "123456-00:00")
    const write = (name: string, text: string) => fs.writeFileSync(join(dir, name), text, { mode: 0o600 })
    const done = ID
    const live = "run_11111111111111111111111111111111"
    const image = "run_22222222222222222222222222222222"
    write(
      done + ".json",
      `{"id":"${done}","object":"localbase.run","owner":"local","target":"/v1/chat/completions","label":"Chat",` +
        `"model":"m","status":"completed","error":null,"requestId":"lbreq_go","createdAt":"2026-12-14T05:00:00.123456789-05:00",` +
        `"startedAt":"2026-12-14T05:00:01-05:00","endedAt":"2026-12-14T05:00:02-05:00","expiresAt":"${future}",` +
        `"output":{"content":"hello","finishReason":"stop","usage":{"total_tokens":3}},"events":9}`
    )
    write(
      live + ".json",
      `{"id":"${live}","object":"localbase.run","owner":"local","target":"/v1/chat/completions","label":"Chat",` +
        `"model":"m","status":"in_progress","error":null,"createdAt":"2026-12-14T10:00:00Z","startedAt":null,` +
        `"endedAt":null,"expiresAt":null,"output":{"content":"part"},"events":4}`
    )
    write(
      image + ".json",
      `{"id":"${image}","object":"localbase.run","owner":"local","target":"/v1/images/generations","label":"Image",` +
        `"model":"","status":"completed","error":null,"createdAt":"2026-12-14T10:00:00Z","startedAt":null,` +
        `"endedAt":null,"expiresAt":"${future}","output":{"content":""},"events":4}`
    )
    write("run_33.json", `{"id":"run_33","status":"completed","expiresAt":"${future}"}`) // no owner
    write("run_44.json", `{"id":"run_45","owner":"local","status":"in_progress"}`) // not its name
    write("other.json", `{"id":"other","owner":"local","status":"in_progress"}`)
    write("run_55.txt", "x")
    const h = newRunHarness({}, {}, dir)
    await flushed(h.mgr)
    expect(fs.readdirSync(dir).sort()).toEqual([done, image, live].map((id) => id + ".json").sort())

    const m = await h.client.get(done)
    expect(m).toMatchObject({
      status: "completed",
      requestId: "lbreq_go",
      createdAt: "2026-12-14T10:00:00.123Z",
      output: { content: "hello", finishReason: "stop", usage: { total_tokens: 3 } },
      lastEventId: 11
    })
    const evs = (await h.client.events(done)).events
    expect(evs.map((e) => [e.id, e.name])).toEqual([
      [10, "snapshot"],
      [11, "end"]
    ])
    for (const id of [live, image]) {
      const r = await h.client.get(id)
      expect([r["status"], r["reason"]]).toEqual(["interrupted", "gateway_restart"])
    }
    expect((await h.client.get(live))["output"]).toEqual({ content: "part" })
    // The interrupted runs were checkpointed again, keeping their event count.
    await flushed(h.mgr)
    const again = JSON.parse(fs.readFileSync(join(dir, live + ".json"), "utf8")) as Record<string, unknown>
    expect([again["status"], again["reason"], again["events"]]).toEqual(["interrupted", "gateway_restart", 4])
  })
})
