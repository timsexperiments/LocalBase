// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { delta, events, script, useGlobals } from "./support.ts"

const tools = await script("tools")
const turn = await script("chat-run")
const making = await script("chat-tools")
const media = await script("chat-media")
const globals = useGlobals()

const answering = (response: () => Response) => globals({ fetch: async () => response() })

const model = (id: string, kind: string, features: ReadonlyArray<string> = []) => ({
  id,
  catalog: { kind, features, capabilities: kind === "image" ? { kind, sizes: ["512x512"] } : undefined },
  device: { installed: true, selected: true }
})
const chatModel = model("chat", "llm", ["tool-calling"])
const models = [chatModel, model("painter", "image")]

describe("requests to the gateway", () => {
  test.each([
    ["a redirect", new Response(null, { status: 302 }), "Your sign-in expired"],
    ["a 401", new Response("{}", { status: 401 }), "Your session ended"],
    ["an error", Response.json({ error: { message: "No such model." } }, { status: 404 }), "No such model."],
    ["a page", new Response("<p>", { headers: { "content-type": "text/html" } }), "unexpected HTML"]
  ])("%s is an error", async (_, response, message) => {
    answering(() => response)
    await expect(tools.api("/v1/models")).rejects.toThrow(message)
  })
})

describe("generation tools", () => {
  test("a chat model is offered only what the person may use", () => {
    const names = (chatting: object, permissions: ReadonlyArray<string>) =>
      making.generationTools(models, chatting, permissions).map((t: any) => t.function.name)
    expect(names(chatModel, ["inference:image", "inference:speech"])).toEqual(["generate_image"])
    expect(names(chatModel, [])).toEqual([])
    expect(names(model("plain", "llm"), ["inference:image"])).toEqual([])
  })

  test("a tool call makes the picture and goes back to the model", async () => {
    const requests: Array<{ path: string; body: any }> = []
    const call = {
      index: 0,
      id: "x",
      function: { name: "generate_image", arguments: '{"model":"painter","prompt":"a"}' }
    }
    const replies = [events(delta({ tool_calls: [call] }), "[DONE]"), events(delta({ content: "Done." }), "[DONE]")]
    globals({
      fetch: async (path: string, init: RequestInit) => {
        requests.push({ path, body: JSON.parse(String(init.body)) })
        return path.endsWith("/images/generations") ? Response.json({ data: [{ b64_json: "AAAA" }] }) : replies.shift()
      }
    })
    const shown: Array<any> = []
    const kept = await turn.runChat({
      model: chatModel,
      models,
      messages: [{ role: "user", content: "draw" }],
      toolsEnabled: true,
      permissions: ["inference:image"],
      instructions: "Be brief.",
      signal: new AbortController().signal,
      append: () => {},
      artifact: (a: object) => shown.push(a),
      register: (url: string) => URL.revokeObjectURL(url)
    })
    expect(requests.map((r) => r.path)).toEqual([
      "/app/api/v1/chat/completions",
      "/app/api/v1/images/generations",
      "/app/api/v1/chat/completions"
    ])
    const system = requests[0]!.body.messages.filter((m: any) => m.role === "system")
    expect(system).toHaveLength(1)
    expect(system[0].content).toMatch(/^Be brief\.\n\n.*generation tools/)
    expect(Number.isInteger(requests[1]!.body.seed)).toBe(true)
    expect(shown.at(-1)).toMatchObject({ state: "complete", media: { kind: "image" } })
    expect(kept.map((m: any) => m.role)).toEqual(["assistant", "tool", "assistant"])
    expect(JSON.parse(kept[1].content)).toMatchObject({ status: "completed", model: "painter" })
  })

  test("a saved size that the model doesn't make gives way to its default", () => {
    const sent = (size: string) => media.imageParameters({ size }, models[1]).size
    expect(["512x512", "1024x1024"].map(sent)).toEqual(["512x512", undefined])
  })

  test.each([
    ["temperature", () => turn.chatParameters({ temperature: 3 })],
    ["maximum output tokens", () => turn.chatParameters({ max_tokens: 0 })],
    ["seed", () => media.imageParameters({ seed: -1 }, models[1])],
    ["steps", () => media.imageParameters({ steps: 151 }, models[1])]
  ])("an out-of-range %s is refused", (field, parameters) => {
    expect(parameters).toThrow(`Invalid ${field}.`)
  })
})
