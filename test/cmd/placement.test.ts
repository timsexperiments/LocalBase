// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { openEnv, TestHost } from "../../src/cmd/env.ts"
import { openLibrary } from "../../src/cmd/imports.ts"
import { fitLine, placementLLM } from "../../src/cmd/placement.ts"
import { GIB } from "../../src/memory/estimate.ts"
import { hostOf, roomyHost, run, sandbox } from "./harness.ts"
import { installWeights } from "./models.ts"

const box = sandbox()

const MODEL = "qwen3.5-4b-q4_k_m"

test("models placement saves what is asked, refuses what can't apply, and resets", async () => {
  const cli = await box.root(roomyHost())
  installWeights(cli.dir, MODEL)
  const placement = (flags = "") => cli.json(`models placement ${MODEL} ${flags}`)
  expect(await placement()).toMatchObject({ requested: { mode: "auto" } })
  expect(await placement("--mode cpu")).toMatchObject({ requested: { mode: "cpu" }, next: { gpuLayers: 0 } })
  const sized = { requested: { contextSize: 16384, contextMode: "explicit" } }
  expect(await placement("--context-size 16384")).toMatchObject(sized)
  // CPU expert layers don't apply to this model on these machines.
  const experts = `models placement ${MODEL} --mode custom --cpu-moe-layers 1 --context-size 4096`
  expect((await cli.run(experts)).code).not.toBe(0)
  expect((await cli.run(`models placement ${MODEL} --mode fastest`)).out).toContain("auto, gpu, cpu or custom")
  expect(await placement()).toMatchObject(sized)
  expect(await placement("--reset")).toMatchObject({ requested: { mode: "auto" } })
  expect(await cli.ok(`models show ${MODEL}`)).toContain("Placement")
}, 60_000)

test("a placement is planned against the configured reserve", async () => {
  const cli = await box.root()
  await cli.store((st) =>
    Effect.gen(function* () {
      const cfg = yield* st.loadConfig()
      yield* st.saveConfig({ ...cfg, systemReserve: { percent: 30, minimumGb: 3 } })
    })
  )
  const reserve = await run(
    Effect.scoped(
      Effect.gen(function* () {
        const e = yield* openEnv(cli.dir)
        return (yield* placementLLM(e, yield* openLibrary(e))).mem.reserveBytes()
      })
    ).pipe(Effect.provideService(TestHost, hostOf(100)))
  )
  expect(reserve).toBe(30 * GIB)
})

test("the fit line judges what is left after the reserve", () => {
  expect(fitLine(8_266_688_480, 16_759_390_208, 8 * GIB)).toMatch(/Does not fit.*needs 7.7 GB.*keeping 8.0 GB/)
  expect(fitLine(GIB, 64 * GIB, 8 * GIB)).toContain("Fits, 55.0 GB to spare of 64.0 GB after keeping 8.0 GB")
})
