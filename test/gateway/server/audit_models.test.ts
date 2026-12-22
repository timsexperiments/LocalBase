// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Each change to the models writes one line when it is made, and one when it is refused. */
import { expect, test } from "bun:test"

import { CHAT_MODEL, newGateway } from "../gatewaytest.ts"

const PLACEMENT = `/_localbase/models/${CHAT_MODEL}/placement`
const UNLOAD = `/_localbase/models/${CHAT_MODEL}/unload`

test("a model change and its refusal each write one audit line", async () => {
  const g = await newGateway({ fake: true, noAuth: true, whole: true })
  const send = async (method: string, path: string, body?: string) =>
    (
      await g.fetch(path, {
        method,
        ...(body === undefined ? {} : { body, headers: { "Content-Type": "application/json" } })
      })
    ).status
  const chat = `{"model":"${CHAT_MODEL}","messages":[{"role":"user","content":"hi"}]}`
  const manage = (action: string, model = CHAT_MODEL) => `{"modelId":"${model}","action":"${action}"}`
  const steps: ReadonlyArray<readonly [string, string, string | undefined, number, string]> = [
    ["POST", "/_localbase/model-management", manage("activate"), 200, "models-changed activate"],
    ["POST", "/_localbase/model-management", manage("enable", "nope"), 400, "models-refused enable"],
    ["POST", "/_localbase/default-chat-models", `{"models":["${CHAT_MODEL}"]}`, 200, "default-models-changed set"],
    ["POST", "/_localbase/default-chat-models", `{"models":["nope"]}`, 400, "default-models-refused set"],
    ["PUT", PLACEMENT, `{"mode":"auto"}`, 200, "placement-changed set"],
    ["DELETE", PLACEMENT, undefined, 200, "placement-changed clear"],
    ["POST", UNLOAD, undefined, 404, "unload-refused unload"],
    ["POST", "/v1/chat/completions", chat, 200, ""],
    ["POST", UNLOAD, undefined, 200, "unload-changed unload"],
    [
      "POST",
      "/_localbase/model-discovery",
      `{"action":"install-recipe","modelId":"nope"}`,
      404,
      "discovery-refused install-recipe"
    ]
  ]
  for (const [method, path, body, status, line] of steps) {
    const from = g.logs.records.length
    const got = await send(method, path, body)
    const lines = g.logs.records
      .slice(from)
      .map((r) => [String(r.ann["event"] ?? ""), String(r.ann["action"] ?? "")])
      .filter(([event]) => event!.startsWith("audit."))
      .map(([event, action]) => `${event!.slice("audit.".length)} ${action}`)
    expect([method, path, got, lines]).toEqual([method, path, status, line === "" ? [] : [line]])
  }
})
