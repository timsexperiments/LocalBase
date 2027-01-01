// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// A computer with several NVIDIA GPUs: every backend is held to the one its model was planned for.
import { expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { definition } from "../../src/backends/definition.ts"
import { plannedGpu } from "../../src/memory/specs.ts"
import { bearerKey } from "../../src/runtime/access.ts"
import type { LaunchCommand } from "../../src/runtime/backend.ts"
import { askProgram } from "../../src/runtime/command.ts"
import { onPlannedGpu } from "../../src/runtime/gpuPin.ts"
import { unusableGpu } from "../../src/runtime/hostPlacement.ts"
import type { Target } from "../../src/runtime/target.ts"
import { setEnv } from "../effects.ts"
import { ensureFakeBackend } from "../fixture.ts"
import { tempDir } from "../tempDirs.ts"
import { nvidiaGpu, vulkanGpus } from "../memory/gpus.ts"
import { controller, failureOf, MODEL_A, newTestLLM, run, StepHost, use } from "./llmtest.ts"
import { capture } from "./logs.ts"
import { newTestService } from "./servicetest.ts"

const [first, twin] = [nvidiaGpu(0), nvidiaGpu(1)]
const a10 = nvidiaGpu(2, { name: "NVIDIA A10 (rev 2)" })
const gpus = [first, twin, a10]
const VULKAN_ORDER = vulkanGpus(a10, first, twin)

const targetOn = (adapter: string, accelerator: string): Target => ({
  ...{ modelId: "m", model: undefined, variant: undefined, dir: "", manual: false, imported: false },
  backend: definition({ id: "b", adapter, platforms: [{ os: "*", arch: "*", accelerator }] })
})

const command = (): LaunchCommand => ({
  ...{ name: "backend", bin: ensureFakeBackend(), args: ["-m", "x"], env: { KEPT: "1" } },
  ...{ access: bearerKey("K"), host: "", port: 0, health: "", budgetMs: 0, annotations: {} }
})

test.each<[string, string | undefined, number | undefined]>([
  ["the first without a choice", undefined, 0],
  ["the one numbered", "2,0", 2],
  ["the one whose UUID is given in short", "GPU-1a", 1],
  ["none when none is named", "", undefined],
  ["none when it isn't there", "7", undefined]
])("models are planned for %s", (_, visible, index) => {
  expect(plannedGpu(gpus, visible)?.index).toBe(index)
})

const LISTED = ["--device", "Vulkan0"]
const WHISPER = "localbase-whisper-gpu-pci-v1"
const IMAGE = "localbase-sd-gpu-pci-v1"
test.each<[string, string, string, ReadonlyArray<string>]>([
  ["llama-server/v1", "vulkan", "", LISTED],
  ["tts-server/v1", "vulkan", "", LISTED],
  ["whisper-server/v1", "vulkan", WHISPER, ["--require-gpu-pci", a10.pci]],
  ["sd-server/v1", "vulkan", IMAGE, ["--require-gpu-pci", a10.pci]],
  ["sd-server/v1", "vulkan", "", []],
  ["crispasr/v1", "vulkan", "", []],
  ["llama-server/v1", "cuda", "", []],
  ["sd-server/v1", "cuda", "", []]
])("%s on %s, answering %p, gets the planned GPU", async (adapter, accelerator, capabilities, args) => {
  setEnv({ CUDA_VISIBLE_DEVICES: "2", GGML_FAKE_GPUS: VULKAN_ORDER, GGML_FAKE_CAPABILITIES: capabilities })
  const logs = capture()
  const pinning = onPlannedGpu(gpus, targetOn(adapter, accelerator), true, command())
  const pinned = await run(pinning.pipe(Effect.provide(logs.layer)))
  expect(pinned.args).toEqual(["-m", "x", ...args])
  expect(pinned.env).toMatchObject({ KEPT: "1", CUDA_VISIBLE_DEVICES: a10.uuid })
  const cannotChoose = accelerator === "vulkan" && args.length === 0
  expect(logs.events("runtime.gpu-not-chosen")).toHaveLength(cannotChoose ? 1 : 0)
})

const MAPPED_OFF = "GGML_VK_DISABLE_HOST_VISIBLE_VIDMEM"
test.each<[string, string, NodeJS.Platform, string | undefined, string | undefined]>([
  ["llama-server/v1", "vulkan", "linux", undefined, "1"],
  ["tts-server/v1", "vulkan", "linux", undefined, "1"],
  ["whisper-server/v1", "vulkan", "linux", undefined, "1"],
  ["sd-server/v1", "vulkan", "linux", undefined, "1"],
  ["crispasr/v1", "vulkan", "linux", undefined, "1"],
  ["sd-server/v1", "vulkan", "linux", "yes", "yes"],
  ["sd-server/v1", "vulkan", "linux", "0", undefined],
  ["sd-server/v1", "vulkan", "linux", "", undefined],
  ["sd-server/v1", "vulkan", "win32", undefined, undefined],
  ["sd-server/v1", "cuda", "linux", undefined, undefined],
  ["crispasr/v1", "rocm", "linux", undefined, undefined]
])("%s on %s on %s, set to %p by the person, starts with card memory unmapped: %p", async (...row) => {
  const [adapter, accelerator, platform, own, expected] = row
  const capability = { "whisper-server/v1": WHISPER, "sd-server/v1": IMAGE }[adapter]
  setEnv({ GGML_FAKE_GPUS: VULKAN_ORDER, GGML_FAKE_CAPABILITIES: capability, [MAPPED_OFF]: own })
  const target = targetOn(adapter, accelerator)
  const { env } = await run(onPlannedGpu([a10], target, true, command(), platform))
  const printed = (await run(askProgram({ bin: "/usr/bin/env", env }, [])))!.split("\n")
  const seen = printed.find((line) => line.startsWith(MAPPED_OFF))
  expect(seen).toBe(expected === undefined ? undefined : `${MAPPED_OFF}=${expected}`)
})

test.each(["", "-1", "MIG-1", "9"])(
  "CUDA_VISIBLE_DEVICES=%p names no GPU to hold a backend to, but Vulkan may still open the card",
  async (visible) => {
    setEnv({ CUDA_VISIBLE_DEVICES: visible, [MAPPED_OFF]: undefined })
    const launch = (accelerator: string) =>
      run(onPlannedGpu(gpus, targetOn("sd-server/v1", accelerator), true, command(), "linux"))
    const { args, env } = await launch("vulkan")
    expect({ args, env }).toEqual({ args: ["-m", "x"], env: { KEPT: "1", [MAPPED_OFF]: "1" } })
    expect((await launch("cuda")).env).toEqual({ KEPT: "1" })
  }
)

test.each<[string, string | undefined]>([
  ["0", undefined],
  ["yes", "yes"]
])("a backend's own %p for card memory wins over the person's", async (own, expected) => {
  setEnv({ [MAPPED_OFF]: "person" })
  const plain = { ...command(), env: { [MAPPED_OFF]: own } }
  const { env } = await run(onPlannedGpu([a10], targetOn("crispasr/v1", "vulkan"), true, plain, "linux"))
  expect(env?.[MAPPED_OFF]).toBe(expected)
})

test.each<[NodeJS.Platform, string | undefined]>([
  ["linux", "1"],
  ["win32", undefined]
])("on a %s computer, card memory is unmapped: %p", async (platform, expected) => {
  setEnv({ [MAPPED_OFF]: undefined })
  const real = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { ...real, value: platform })
  try {
    const { env } = await run(onPlannedGpu([a10], targetOn("crispasr/v1", "vulkan"), true, command()))
    expect(env?.[MAPPED_OFF]).toBe(expected)
  } finally {
    Object.defineProperty(process, "platform", real)
  }
})

test("a CPU backend, and a computer without an NVIDIA GPU, start as they are", async () => {
  const plain = command()
  expect(await run(onPlannedGpu(gpus, targetOn("llama-server/v1", "cpu"), true, plain))).toBe(plain)
  expect(await run(onPlannedGpu([], targetOn("llama-server/v1", "vulkan"), true, plain))).toBe(plain)
})

test("a GPU Vulkan does not list refuses a model that needs it, and leaves others the CPU, not another GPU", async () => {
  setEnv({ GGML_FAKE_GPUS: vulkanGpus(a10) })
  const target = targetOn("llama-server/v1", "vulkan")
  const refusal = async (name: string) => await failureOf(onPlannedGpu(gpus, target, true, { ...command(), name }))
  expect(await refusal("tts-server")).toMatchObject({
    code: "backend_unavailable",
    message: expect.not.stringContaining("chat model")
  })
  expect(await refusal("llama-server")).toMatchObject({ message: expect.stringContaining("for a chat model") })
  expect((await run(onPlannedGpu(gpus, target, false, command()))).args).toEqual(["-m", "x", "--device", "none"])
})

test.each([
  ["in PCI order", VULKAN_ORDER, undefined],
  ["in another order", vulkanGpus(twin, first, a10), "placement_mismatch"]
])(
  "a chat model on one of two identical GPUs listed %s runs on the planned one or not at all",
  async (_, listed, code) => {
    setEnv({ CUDA_VISIBLE_DEVICES: "1", GGML_FAKE_GPUS: listed })
    const { m } = await newTestLLM(controller(new StepHost(50)), { gpus: Effect.succeed(gpus) })
    const refused = await use(m, MODEL_A)
    if (code === undefined) expect(refused).toBeUndefined()
    else expect(refused).toMatchObject({ code })
  },
  30_000
)

test("transcription runs on the CPU when Vulkan does not show the GPU, and says which driver to install", async () => {
  setEnv({ GGML_FAKE_CAPABILITIES: WHISPER, GGML_FAKE_GPUS: vulkanGpus(first) })
  const logs = capture()
  const pinning = onPlannedGpu([a10], targetOn("whisper-server/v1", "vulkan"), true, command())
  expect((await run(pinning.pipe(Effect.provide(logs.layer)))).args).toEqual(["-m", "x", "--no-gpu"])
  const [told] = logs.events("runtime.gpu-not-usable")
  expect(told?.message).toContain(a10.name)
  expect(told?.message).toContain("NVIDIA's Vulkan driver")
})

/** A program of the test's own. */
const script = (body: string): string => {
  const bin = join(tempDir(), "engine")
  writeFileSync(bin, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  return bin
}
const NOT_FOUND = "echo 'error: --require-gpu-pci requires exactly one matching discrete Vulkan GPU' >&2"
const REQUIRED = ["-m", "x", "--require-gpu-pci", a10.pci]

test.each([
  ["a transcription engine that fails for another reason", "whisper-server/v1", WHISPER, "echo 'out of memory' >&2"],
  ["an image engine that does not find it", "sd-server/v1", IMAGE, NOT_FOUND]
])("%s is still held to the GPU", async (_, adapter, capability, answer) => {
  const bin = script(`[ "$1" = --localbase-capabilities ] && { echo ${capability}; exit 0; }\n${answer}\nexit 1`)
  const pinned = await run(onPlannedGpu([a10], targetOn(adapter, "vulkan"), true, { ...command(), bin }))
  expect(pinned.args).toEqual(REQUIRED)
})

test("a transcription engine that never finishes its answer is still held to the GPU", async () => {
  const asked = join(tempDir(), "asked")
  const bin = script(
    `[ "$1" = --localbase-capabilities ] && { echo ${WHISPER}; exit 0; }\n${NOT_FOUND}\ntouch '${asked}'\nexec sleep 60`
  )
  const pinning = onPlannedGpu([a10], targetOn("whisper-server/v1", "vulkan"), true, { ...command(), bin })
  const pinned = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(pinning)
    while (!existsSync(asked)) yield* Effect.promise(() => Bun.sleep(5))
    yield* TestClock.adjust("10 seconds")
    return yield* Fiber.join(fiber)
  })
  expect((await run(pinned.pipe(Effect.provide(TestClock.layer())))).args).toEqual(REQUIRED)
})

const engine = (gpusSeen: string) =>
  script(`GGML_FAKE_CAPABILITIES=${WHISPER} GGML_FAKE_GPUS='${gpusSeen}' exec '${ensureFakeBackend()}' "$@"`)
const SEES = vulkanGpus(a10)

test.each<[string, string | undefined, string | undefined, string | undefined]>([
  ["both engines miss the GPU", "", "", "chat, embedding and transcription"],
  ["only the chat engine misses it", "", SEES, "chat and embedding"],
  ["only the transcription engine misses it", SEES, "", "transcription"],
  ["the chat engine misses it and there is no other", "", undefined, "chat and embedding"],
  ["the transcription engine misses it and there is no other", undefined, "", "transcription"],
  ["both see it", SEES, SEES, undefined],
  ["there is no engine", undefined, undefined, undefined]
])("doctor speaks only for the engines it can ask: %s", async (_, chat, transcription, models) => {
  const own = {
    "llama-server": chat === undefined ? "" : engine(chat),
    "whisper-server": transcription === undefined ? "" : engine(transcription)
  }
  const expected = models === undefined ? undefined : { name: a10.name, models }
  expect(await run(unusableGpu(tempDir(), own, [a10]))).toEqual(expected)
})

test("a transcription model starts with the planned GPU, and without it", async () => {
  const { backend } = targetOn("whisper-server/v1", "vulkan")
  setEnv({ GGML_FAKE_CAPABILITIES: WHISPER, GGML_FAKE_GPUS: vulkanGpus(first) })
  const { s } = await newTestService(undefined, { gpus: Effect.succeed(gpus) })
  const gate = s.d.gate!
  s.d.gate = (id) => Effect.map(gate(id), (answer) => ({ ...answer, target: { ...answer.target!, backend } }))
  expect(await use(s, "a")).toBeUndefined()
  setEnv({ GGML_FAKE_GPUS: vulkanGpus(twin) })
  expect(await use(s, "b")).toBeUndefined()
}, 30_000)
