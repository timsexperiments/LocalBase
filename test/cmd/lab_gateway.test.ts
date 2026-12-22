// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { openEnv, storeOf } from "../../src/cmd/env.ts"
import { probeModel } from "../../src/instance/smoke.ts"
import { freePort, portFree } from "../fixture.ts"
import { run, sandbox } from "./harness.ts"
import { CHAT_SMALL, EMBEDDING, exerciseEveryModality, start } from "./lab.ts"

const box = sandbox()

const MODALITIES = ["llm", "stt", "tts", "image"]

test("a gateway puts its runtimes on the ports asked for, and stops them before it says it has stopped", async () => {
  const runtimePortBase = await freePort(5)
  const g = await start(box.path("lab"), { runtimePortBase })
  box.cleanup(g.stop)
  await exerciseEveryModality(g)
  const taken = await Promise.all(MODALITIES.map(async (_, i) => !(await portFree(runtimePortBase + i))))
  expect(taken).toEqual(MODALITIES.map(() => true))

  const cli = box.cliAt(g.root)
  const headers = { authorization: `Bearer ${g.keys.user}` }
  const model: any = await (await fetch(`${g.base}/v1/models/${CHAT_SMALL}`, { headers })).json()
  expect(model.context_length).toBeGreaterThan(0)
  expect(await cli.json(`connect --model ${CHAT_SMALL}`)).toMatchObject({
    context: { tokens: model.context_length, source: "gateway" }
  })
  await run(
    Effect.scoped(
      Effect.gen(function* () {
        const e = yield* openEnv(g.root)
        yield* probeModel({ ...e, store: storeOf(e) }, CHAT_SMALL, "chat", "responses")
        yield* probeModel({ ...e, store: storeOf(e) }, EMBEDDING, "embeddings", null)
      })
    )
  )

  expect(await g.stop()).toBe(0)
  const names = g.events().map((e) => (e["eventName"] === "runtime.stopped" ? e["runtime"] : e["eventName"]))
  const beforeStopped = names.slice(0, names.indexOf("gateway.stopped"))
  expect(MODALITIES.filter((m) => !beforeStopped.includes(m))).toEqual([])
  expect(names.slice(beforeStopped.length).filter((n) => MODALITIES.includes(String(n)))).toEqual([])
}, 180_000)
