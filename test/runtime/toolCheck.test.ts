// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Finding out by trying whether a model uses tools: what each answer means, and when a try may run. */
import { expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { join } from "node:path"
import { primary } from "../../src/catalog/spec.ts"
import type { Geometry } from "../../src/gguf/gguf.ts"
import { can, capabilitiesFor } from "../../src/runtime/capabilities.ts"
import { type LLMDeps } from "../../src/runtime/llm.ts"
import { IdleRecovery } from "../../src/runtime/recovery.ts"
import type { SpareTime } from "../../src/runtime/supervisor.ts"
import { checkTools, heldBytes, MAX_TRIES } from "../../src/runtime/toolCheck.ts"
import type { ToolCheck } from "../../src/store/records.ts"
import { openStore, serveLocal } from "../effects.ts"
import { writeShape } from "../gguf/builder.ts"
import { controller, MODEL_A, MODEL_B, newTestLLM, run, sleep, StepHost, use, waitFor, withEnv } from "./llmtest.ts"
import { capture } from "./logs.ts"
import { addPeer } from "./servicetest.ts"

const SUBJECT = { modelId: "m", artifactSha256: "a".repeat(64), engine: "e1", template: "t1" }

type Reply = string | ((request: Request) => Promise<Response>)
/** A stream of these pieces. */
const reply = (finish_reason: string | null, ...deltas: ReadonlyArray<object>) =>
  [...deltas.map((delta) => ({ delta, finish_reason: null })), { delta: {}, finish_reason }]
    .map((choice) => `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`)
    .join("") + "data: [DONE]\n\n"
/** A call whose arguments come in two pieces, as an engine sends them. */
const calling = (name: string, args: string, finish: string | null = "tool_calls") => {
  const piece = (fn: object) => ({ tool_calls: [{ index: 0, function: fn }] })
  return reply(finish, piece({ name, arguments: args.slice(0, 5) }), piece({ arguments: args.slice(5) }))
}
const WORKS = calling("report_number", '{"number":42}')
const TEXT = reply("stop", { content: '{"name":"report_number",' }, { content: '"arguments":{"number":42}}' })
const CUT = reply("length", { content: "Let me think" })

const atOnce: SpareTime = (work) => Effect.asSome(work)

/** An engine that gives these replies in turn, the last one for ever. check() is one load of its model. */
const engine = async (...replies: ReadonlyArray<Reply>) => {
  let counters = "# HELP\nllamacpp:prompt_tokens_total 90\nllamacpp:tokens_predicted_total 10\n"
  const store = await openStore()
  const asked: Array<any> = []
  const { url } = serveLocal(async (request) => {
    if (request.url.endsWith("/metrics")) return new Response(counters)
    const next = replies[Math.min(asked.length, replies.length - 1)]
    asked.push(await request.json())
    return typeof next === "function" ? next(request) : new Response(next)
  })
  const check = (spare = atOnce, fits = (_tokens: number, _tries: number) => true) =>
    run(checkTools(store, { baseUrl: url, headers: {} }, SUBJECT, spare, fits))
  const known = () => run(store.toolCheckFor(SUBJECT.modelId, SUBJECT.artifactSha256))
  return { store, asked, check, known, counts: (text: string) => (counters = text) }
}

test.each<[string, ReadonlyArray<Reply>, ToolCheck]>([
  ["a call", [WORKS], { usesTools: true, misses: 0, tries: 1 }],
  [
    "a call with a garbled number",
    [calling("report_number", '{"number":5500000000000000}')],
    { usesTools: true, misses: 0, tries: 1 }
  ],
  ["calls written as text, three times", [TEXT], { usesTools: false, misses: 3, tries: 3 }],
  ["a call after two answers without", [TEXT, TEXT, WORKS], { usesTools: true, misses: 2, tries: 3 }],
  ["an answer that was cut", [CUT], { usesTools: undefined, misses: 0, tries: 1 }],
  ["two without and one cut", [TEXT, TEXT, CUT], { usesTools: undefined, misses: 2, tries: 3 }],
  ["a tool nobody offered", [calling("other", '{"number":1}')], { usesTools: undefined, misses: 0, tries: 1 }],
  ["a call without its number", [calling("report_number", "{}")], { usesTools: undefined, misses: 0, tries: 1 }],
  [
    "a call that can't be read",
    [calling("report_number", '{"number":')],
    { usesTools: undefined, misses: 0, tries: 1 }
  ],
  ["no JSON", ["<html>"], { usesTools: undefined, misses: 0, tries: 1 }],
  [
    "a stream that broke off",
    [calling("report_number", '{"number":42}', null)],
    { usesTools: undefined, misses: 0, tries: 1 }
  ],
  ["an error in the stream", ['data: {"error":{"message":"no"}}\n\n'], { usesTools: undefined, misses: 0, tries: 1 }],
  ["a broken event", ["data: {\n\n"], { usesTools: undefined, misses: 0, tries: 1 }],
  ["no choices", ['data: {"choices":[]}\n\n'], { usesTools: undefined, misses: 0, tries: 1 }],
  ["an error", [async () => new Response(WORKS, { status: 500 })], { usesTools: undefined, misses: 0, tries: 1 }]
])("%s", async (_name, replies, want) => {
  const e = await engine(...replies)
  await e.check()
  expect(await e.known()).toEqual(want)
})

test("each question differs, asks calmly and says nothing of the person", async () => {
  const e = await engine(TEXT)
  await e.check()
  expect(new Set(e.asked.map((q) => q.messages[0].content)).size).toBe(3)
  for (const q of e.asked) {
    expect(q).toMatchObject({ stream: true, temperature: 0, chat_template_kwargs: { enable_thinking: false } })
    expect(q.messages).toHaveLength(1)
  }
})

test("what is known isn't tried again, and what can't be found out is given up", async () => {
  const sure = await engine(TEXT)
  for (let i = 0; i < 3; i++) await sure.check()
  expect(sure.asked).toHaveLength(3)
  const unsure = await engine(CUT)
  for (let i = 0; i < MAX_TRIES + 5; i++) await unsure.check()
  expect(unsure.asked).toHaveLength(MAX_TRIES)
  expect((await unsure.known())?.usesTools).toBeUndefined()
})

test("tries that are always cut short end too, and count neither way", async () => {
  const e = await engine(() => new Promise<Response>(() => {}))
  const cutShort: SpareTime = (work) =>
    Effect.timeoutOption(work, 20).pipe(Effect.map((o) => (Option.isSome(o) ? o : Option.none())))
  await e.check(cutShort)
  expect(await e.known()).toEqual({ usesTools: undefined, misses: 0, tries: MAX_TRIES })
})

test("another engine or template starts again, and a call in use outweighs the tries", async () => {
  const e = await engine(TEXT)
  await e.check()
  await run(e.store.forgetOtherToolChecks(SUBJECT))
  expect((await e.known())?.usesTools).toBe(false)
  for (const change of [{ engine: "e2" }, { template: "t2" }]) {
    await run(e.store.forgetOtherToolChecks({ ...SUBJECT, ...change }))
    expect(await e.known()).toBeUndefined()
    await e.check()
  }
  await run(e.store.recordToolsWork(SUBJECT))
  expect((await e.known())?.usesTools).toBe(true)
  await run(e.store.recordToolMiss(SUBJECT))
  expect((await e.known())?.usesTools).toBe(true)
})

test("no try is made, or counted, when the chats the engine holds may not fit beside it", async () => {
  const full = await engine(TEXT)
  const seen: Array<[number, number]> = []
  // Room for two tries.
  await full.check(atOnce, (tokens, tries) => seen.push([tokens, tries]) <= 2)
  expect(seen).toEqual([
    [100, 1],
    [100, 2],
    [100, 3]
  ])
  expect(await full.known()).toEqual({ usesTools: undefined, misses: 2, tries: 2 })
  // The next load goes on from there.
  await full.check()
  expect((await full.known())?.usesTools).toBe(false)
  const silent = await engine(TEXT)
  silent.counts("")
  await silent.check()
  expect([silent.asked.length, await silent.known()]).toEqual([0, undefined])
})

test("what an engine needs to put chats aside is never estimated below what it took", () => {
  const MIB = 2 ** 20
  const shape = (o: Partial<Geometry>): Geometry => ({
    ...{
      architecture: "x",
      blockCount: 1,
      fullKVHeads: 0,
      swaKVHeads: 0,
      slidingWindow: 0,
      keyLength: 0,
      valueLength: 0
    },
    ...{
      swaKeyLength: 0,
      swaValueLength: 0,
      q8Compatible: true,
      recurrentBytesPerSlot: 0,
      contextLength: 0,
      decisionType: ""
    },
    ...o
  })
  const gemma = shape({
    ...{ fullKVHeads: 8, keyLength: 512, valueLength: 512 },
    ...{ swaKVHeads: 320, swaKeyLength: 256, swaValueLength: 256, slidingWindow: 1024 }
  })
  const coder = shape({ fullKVHeads: 56, keyLength: 128, valueLength: 128 })
  const held = (g: Geometry, tokens: number, requests: number) =>
    heldBytes(g, "q8_0", { tokens, requests, tries: 1 }) / MIB
  // Measured with Gemma 4 12B after five requests: 2,254 MiB, which its engine dropped.
  expect(held(gemma, 5190, 5)).toBeGreaterThan(2254)
  expect(held(gemma, 5060, 1)).toBeLessThan(2048)
  // One without a sliding window keeps no such points, so many requests are fine.
  expect(held(coder, 30_000, 50)).toBeLessThan(2048)
})

// ---- in a running LocalBase --------------------------------------------------------------------

const newRuntime = async (deps: Partial<LLMDeps> = {}, host = new StepHost(50)) => {
  const logs = capture()
  const llm = await newTestLLM(controller(host), { spareAfterMs: 50, ...deps }, logs.layer)
  const weights = primary(llm.m.d.catalog.byId(MODEL_A)!)!
  const sha = weights.sha256
  writeShape(join(llm.models, weights.filename))
  return {
    ...{ ...llm, logs },
    /** Loads the model as a request does, with this environment. */
    load: (env: Record<string, string> = {}) => withEnv(env, () => use(llm.m, MODEL_A)),
    known: () => run(llm.store.toolCheckFor(MODEL_A, sha)),
    says: async () => {
      const spec = llm.m.d.catalog.byId(MODEL_A)!
      const caps = await run(capabilitiesFor(llm.store, llm.m.d.catalog, spec, llm.models))
      return [can(caps, "tool-calling"), caps.toolsTried]
    }
  }
}
type Runtime = Awaited<ReturnType<typeof newRuntime>>
const settled = (r: Runtime) => waitFor("an answer", async () => (await r.known())?.usesTools !== undefined)
const begun = (r: Runtime) => waitFor("a try", async () => ((await r.known())?.tries ?? 0) > 0)

test("a try decides against the template, either way", async () => {
  const no = await newRuntime()
  await no.load({ GGML_FAKE_TOOL_CALLS: "1" })
  await settled(no)
  expect(await no.says()).toEqual([false, true])
  expect(no.logs.events("runtime.tools-tried").map((r) => r.ann["uses_tools"])).toEqual([false])
  const yes = await newRuntime()
  await yes.load({ GGML_FAKE_USES_TOOLS: "1" })
  await settled(yes)
  expect(await yes.says()).toEqual([true, true])
}, 30_000)

test("a try is no request: the model isn't busy, and a request is served at once and ends it", async () => {
  const r = await newRuntime()
  await r.load({ GGML_FAKE_DELAY_MS: "60000" })
  await begun(r)
  expect([r.m.busy(), r.m.activity(), r.m.snapshot().active, r.m.idle()]).toEqual([
    false,
    { inFlight: 0, queued: 0 },
    0,
    true
  ])
  const lease = await run(r.m.acquire(MODEL_A))
  // The one slot is the request's, though the try's answer would have taken a minute.
  expect([lease.waitedMs < 1000, r.m.activity().inFlight]).toEqual([true, 1])
  await sleep(200)
  expect(await r.known()).toEqual({ usesTools: undefined, misses: 0, tries: 1 })
  lease.release()
  await waitFor("another try", async () => (await r.known())?.tries === 2)
}, 30_000)

test("a try is only made while nobody uses the model", async () => {
  const r = await newRuntime()
  const lease = await withEnv({ GGML_FAKE_USES_TOOLS: "1" }, () => run(r.m.acquire(MODEL_A)))
  await sleep(300)
  expect(await r.known()).toBeUndefined()
  lease.release()
  await settled(r)
}, 30_000)

test("nor while another runtime works", async () => {
  const host = new StepHost(50)
  const mem = controller(host)
  const recovery = new IdleRecovery(mem)
  await addPeer({ mem, host, recovery }, "image", 1, { idle: false })
  const r = await newRuntime({ recovery, memory: mem })
  await r.load()
  await sleep(300)
  expect(await r.known()).toBeUndefined()
}, 30_000)

test.each<[string, (r: Runtime) => Promise<unknown>]>([
  ["an unload", (r) => run(r.m.unload(MODEL_A, 0))],
  ["another model", (r) => use(r.m, MODEL_B)],
  [
    "memory running out",
    (r) =>
      run(
        Effect.andThen(
          Effect.sync(() => r.m.claimIdle()),
          r.m.stopClaimed()
        )
      )
  ],
  ["LocalBase stopping", (r) => run(r.m.close())]
])(
  "%s doesn't wait for a try",
  async (_name, stop) => {
    const r = await newRuntime()
    await r.load({ GGML_FAKE_DELAY_MS: "60000" })
    await begun(r)
    await stop(r)
    expect(r.m.resident()?.modelId).not.toBe(MODEL_A)
    expect((await r.known())?.usesTools).toBeUndefined()
  },
  20_000
)

test("a model loaded without its prompt cache isn't tried: the chat it holds would be lost", async () => {
  const r = await newRuntime({}, new StepHost(17))
  r.m.setConfig({ ...r.m.config(), ctxSize: 32768 })
  await r.load()
  expect(r.m.running().plan?.promptCacheMiB).toBe(0)
  await sleep(300)
  expect(await r.known()).toBeUndefined()
}, 30_000)

test("nor is one that has read more than fits in it", async () => {
  const r = await newRuntime()
  await r.load({ GGML_FAKE_TOKENS: "1000000" })
  await sleep(300)
  expect(await r.known()).toBeUndefined()
}, 30_000)
