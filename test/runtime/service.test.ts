// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// What only a media runtime does; the lifecycle it shares with chat is in lifecycle.test.ts.
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { loadSync } from "../../src/backends/definition.ts"
import { primary } from "../../src/catalog/spec.ts"
import { GIB, observedMargin } from "../../src/memory/estimate.ts"
import { BACKEND_KEY_VARIABLE } from "../../src/runtime/access.ts"
import { failure, isStartupFailed, ModelNotFoundError } from "../../src/runtime/errors.ts"
import { Life } from "../../src/runtime/life.ts"
import { mediaShape } from "../../src/runtime/plan.ts"
import { mediaBinary } from "../../src/runtime/service.ts"
import { whisperCommand } from "../../src/runtime/transcription.ts"
import { setEnv } from "../effects.ts"
import { ensureFakeBackend } from "../fixture.ts"
import { startSampledService } from "./lifecycletest.ts"
import { failureOf, run, tempDir, use, waitFor } from "./llmtest.ts"
import { capture } from "./logs.ts"
import { newTestService } from "./servicetest.ts"

test("the model a request switches to becomes the active one", async () => {
  const { s } = await newTestService()
  expect(await run(s.resolve(""))).toBe("a")
  await use(s, "b")
  expect(await run(s.resolve(""))).toBe("b")
  expect(await failureOf(s.resolve("nope"))).toBeInstanceOf(ModelNotFoundError)
}, 30_000)

test("a load past its own time limit fails its request, however short the queue's is", async () => {
  setEnv({ GGML_FAKE_STARTUP_MS: "30000" })
  const { s } = await newTestService(undefined, { queueTimeoutMs: 100, startupMs: 700 })
  const began = Date.now()
  expect(isStartupFailed(await use(s, "a"))).toBe(true)
  expect(Date.now() - began).toBeGreaterThanOrEqual(700)
  expect(Date.now() - began).toBeLessThan(15_000)
}, 30_000)

test("an ended switch downloads no backend", async () => {
  const { s } = await newTestService(undefined, { binaries: {}, runtimesDir: tempDir() })
  const life = new Life()
  const ended = failure("ended")
  life.cancel(ended)
  const { target } = await run(s.d.gate!("a"))
  expect(await failureOf(mediaBinary(s.d, life, "crispasr", target!))).toBe(ended)
})

test.skipIf(process.platform !== "darwin")(
  "a peak is recorded for the backend that ran, raises the next admission, and is written again when it could not be",
  async () => {
    let bytes = 7 * GIB
    const logs = capture()
    const sample = () => Effect.sync(() => bytes)
    const { s, store, spec } = await startSampledService({ sample, samplePeriodMs: 20 }, logs)
    const peaks = () => run(store.observedPeaks(spec.modelId, primary(spec)!.sha256))
    const recorded = (peakBytes: number) => async () => (await peaks()).some((p) => p.peakBytes === peakBytes)
    await waitFor("the first peak", recorded(7 * GIB))
    const target = (await run(s.d.gate!(spec.modelId))).target!
    expect((await peaks()).map((p) => p.launchShape)).toEqual([mediaShape(target.backend.id)])
    expect((await run(s.demand(target))).unifiedBytes).toBeGreaterThanOrEqual(7 * GIB + observedMargin(7 * GIB))

    const refuse = (op: string) =>
      `CREATE TRIGGER planted_${op} BEFORE ${op} ON model_observed_memory BEGIN SELECT RAISE(ABORT, 'planted'); END`
    for (const op of ["INSERT", "UPDATE"]) await run(store.sql.unsafe(refuse(op)))
    bytes = 9 * GIB
    await waitFor("word of the failed write", () => logs.events("store.observed-peak-write-failed").length > 0)
    for (const op of ["INSERT", "UPDATE"]) await run(store.sql.unsafe(`DROP TRIGGER planted_${op}`))
    await waitFor("the higher peak", recorded(9 * GIB))
  },
  30_000
)

const whisper = async (cacheDir: string, backendId = "whisper.cpp-cpu", bin = ensureFakeBackend()) => {
  const { s } = await newTestService()
  const { target } = await run(s.d.gate!("a"))
  const t = { ...target!, backend: loadSync("").get(backendId)! }
  const context = { cacheDir, modality: "stt", spec: () => undefined, binary: () => Effect.succeed(bin) }
  return run(whisperCommand(context, new Life(), t, "127.0.0.1", 1, "m.bin"))
}

test.each([
  ["whisper.cpp-cpu", true],
  ["whisper.cpp-vulkan", false]
])("%s keeps whisper-server off the GPU: %p", async (id, off) => {
  const { args, access } = await whisper(tempDir(), id)
  expect(args.includes("--no-gpu")).toBe(off)
  expect(args).toContain(access.basePath)
  expect(access.headers).toEqual({ authorization: `Bearer ${access.env[BACKEND_KEY_VARIABLE]}` })
})

describe("whisper-server's voice detection", () => {
  const detectorOf = (args: ReadonlyArray<string>) => args[args.indexOf("--vad-model") + 1]!

  test("uses the detector LocalBase carries, and writes it again when it was changed", async () => {
    const cache = join(tempDir(), "cache")
    const first = await whisper(cache)
    expect(first.detectsVoice).toBe(true)
    expect(first.args).toEqual(
      expect.arrayContaining(["--suppress-nst", "--split-on-word", "--vad", "--no-language-probabilities"])
    )
    const detector = detectorOf(first.args)
    const original = fs.readFileSync(detector)
    fs.writeFileSync(detector, "damaged")
    expect(detectorOf((await whisper(cache)).args)).toBe(detector)
    expect(fs.readFileSync(detector).equals(original)).toBe(true)
    expect(fs.readdirSync(cache)).toHaveLength(1)
  })

  test("hears whispers: more sensitive than whisper-server's own settings, where the build allows it", async () => {
    const { args } = await whisper(tempDir())
    const valueOf = (flag: string) => Number(args[args.indexOf(flag) + 1])
    expect(valueOf("--vad-threshold")).toBeLessThan(0.5)
    expect(valueOf("--vad-speech-pad-ms")).toBeGreaterThan(30)

    setEnv({ GGML_FAKE_USAGE: "--vad --vad-model FNAME --no-language-probabilities" })
    const older = await whisper(tempDir())
    expect(older.detectsVoice).toBe(true)
    expect(older.args.filter((a) => a.startsWith("--vad-"))).toEqual(["--vad-model"])
  })

  test("leaves no part of the detector behind when it can't be put in place", async () => {
    const cache = tempDir()
    fs.mkdirSync(join(cache, "silero-vad-v5.1.2.bin"))
    expect((await whisper(cache)).detectsVoice).toBe(false)
    expect(fs.readdirSync(cache)).toEqual(["silero-vad-v5.1.2.bin"])
  })

  test.each([
    ["no such options", "usage: whisper-server", []],
    ["only the option against sounds", "-sns, --suppress-nst  suppress", ["--suppress-nst"]],
    ["no way to leave out the probabilities", "--suppress-nst --vad --vad-model FNAME", ["--suppress-nst"]],
    ["options that only start the same", "--vad-model FNAME --no-language-probabilities --suppress-nst-x", []]
  ])("is off for a build with %s", async (_, usage, speech) => {
    setEnv({ GGML_FAKE_USAGE: usage })
    const { args, detectsVoice } = await whisper(tempDir())
    expect(detectsVoice).toBe(false)
    const options = ["--suppress-nst", "--split-on-word", "--no-language-probabilities", "--vad", "--vad-model"]
    expect(args.filter((a) => options.includes(a))).toEqual(speech)
  })

  test.each([
    ["the detector can't be written", () => join(ensureFakeBackend(), "cache"), undefined],
    ["the build can't be asked", tempDir, "/nonexistent/whisper-server"]
  ])("is off when %s", async (_, cache, bin) => {
    expect((await whisper(cache(), undefined, bin)).detectsVoice).toBe(false)
  })
})
