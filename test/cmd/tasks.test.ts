// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { existsSync, readFileSync, truncateSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { deviceId, probeAccelerators } from "../../src/backends/host.ts"
import { openEnv, storeOf } from "../../src/cmd/env.ts"
import { withOperation } from "../../src/lease/lease.ts"
import { provisionModel } from "../../src/library/provision.ts"
import { planTask } from "../../src/library/taskPlan.ts"
import { readEnv } from "../../src/cmd/readenv.ts"
import { sleep } from "../effects.ts"
import { nvidiaGpu } from "../memory/gpus.ts"
import { hostOf, roomyHost, run, sandbox } from "./harness.ts"
import { catalogFile, tinyChat } from "./models.ts"

const box = sandbox()

const CHAT = "qwen3.5-4b-q4_k_m"

/** Speech, images and video have no backend that runs without a GPU. */
const accelerators = await run(probeAccelerators())
const hasGpu = accelerators.includes("metal") || accelerators.includes("vulkan")

test("the defaults can be shown and validated without creating a root", async () => {
  const cli = box.noRoot(roomyHost())
  expect((await cli.fails("", "config show")).out).not.toContain("reset")
  await cli.ok("config validate --file", box.write("defaults.toml", (await cli.run("config show --defaults")).stdout))
  expect(existsSync(cli.dir)).toBe(false)
})

test.each([
  ["chat", "qwen3.5-4b"],
  ["coding", "qwen3.5-4b"],
  ["embeddings", "qwen3-embedding"],
  ["decisions", "clef"],
  ["transcription", "whisper-base"],
  ...(hasGpu
    ? [
        ["speech", "qwen3-tts"],
        ["image", "dreamshaper"],
        ["image-edit", "juggernaut"]
      ]
    : [])
] as Array<[string, string]>)(
  "a fresh machine is recommended a small model for %s, and gets no root",
  async (task, model) => {
    const cli = box.noRoot(roomyHost(true))
    const plan = await cli.json(`models recommend --task ${task}`)
    expect(plan).toMatchObject({ initialized: false, unchecked: expect.arrayContaining(["inference"]) })
    expect(plan.recommendedModelId).toStartWith(model)
    expect(existsSync(cli.dir)).toBe(false)
  }
)

test.each([
  ["--max-weights-mb 0", roomyHost(true), "over_weight_budget"],
  [`--model ${CHAT} --vram 4`, roomyHost(true), "over_vram_limit"],
  ["", hostOf(64, 10), "free_memory"],
  ["", hostOf(64, 4, false, "critical"), "critical_memory_pressure"]
])("a chat plan with %j on this computer recommends nothing, and says why", async (flags, host, reason) => {
  const plan = await box.noRoot(host).json(`models recommend --task chat ${flags}`)
  expect(plan).toMatchObject({ status: "no_match", recommendedModelId: null })
  expect(plan.models[0].reasons).toContain(reason)
})

const SEES = "qwen3.5-4b-vision-q4_k_m"
const BEST = "qwen3.6-35b-a3b-iq4_nl_xl"
test.each([
  [64, 48, SEES, BEST, 0],
  [64, 20, SEES, BEST, 10],
  [64, 10, null, BEST, 20],
  [16, 16, SEES, SEES, 0],
  [8, 8, null, null, null]
])("with %d GiB, %d free, chat starts with %p and is best with %p", async (gib, free, quick, best, more) => {
  const cli = box.noRoot(hostOf(gib, free))
  const plan = await cli.json("models recommend --task chat")
  expect(plan).toMatchObject({ recommendedModelId: quick, bestModelId: best })
  if (more === null) expect(plan.bestFreeFirstBytes).toBeNull()
  else expect(Math.ceil(plan.bestFreeFirstBytes / 2 ** 30)).toBe(more)
})

test.each([
  ["chat", "qwen3.6-35b"],
  ["coding", "qwen3.6-35b"],
  ["embeddings", "qwen3-embedding-4b"],
  ["decisions", "clef-q4"],
  ["transcription", "whisper-large-v3-turbo-q5_0"],
  ...(hasGpu
    ? [
        ["speech", "qwen3-tts"],
        ["image", null],
        ["image-edit", "juggernaut"]
      ]
    : []),
  // Video runs only on Apple silicon.
  ...(hasGpu ? [["video", accelerators.includes("metal") ? "fastwan" : null]] : [])
] as Array<[string, string | null]>)("with 64 GiB, the best model for %s is %p", async (task, model) => {
  for (const unified of [true, false]) {
    const { bestModelId } = await box.noRoot(hostOf(64, 64, unified)).json(`models recommend --task ${task}`)
    if (model === null) expect(bestModelId).toBeNull()
    else expect(bestModelId).toStartWith(model)
  }
})

test("without unified memory, the best model also says when other apps must close, and its GPU memory", async () => {
  const cli = box.noRoot(hostOf(64, 2, false))
  const plan = await cli.json("models recommend --task chat")
  expect(plan).toMatchObject({ bestModelId: BEST, gpuMemoryBytes: null })
  expect(Math.ceil(plan.bestFreeFirstBytes / 2 ** 30)).toBe(28)
  const said = await cli.ok("models recommend --task chat")
  expect(said).toMatch(/Best for this computer[^\n]* GiB on the GPU[^\n]*Review the license/)
  expect(said).toContain("about 28 GiB more must be free")
  // The same model is both, and still needs the room.
  expect(await box.noRoot(hostOf(16, 2, false)).ok("models recommend --task chat")).toMatch(
    /Quick start and best for this computer[^]*Close other apps/
  )
})

test("a model planned to need more than the NVIDIA GPU has isn't the best, unless it can run partly on the CPU", async () => {
  const dir = box.noRoot().dir
  const planFor = async (task: string, gib: number) => {
    const gpu = nvidiaGpu(0, { freeBytes: gib * 2 ** 30, totalBytes: gib * 2 ** 30 })
    const planned = Effect.gen(function* () {
      const e = yield* readEnv(dir, true)
      const request = { task, api: "", modelId: "", vramGb: undefined, maxWeightsMb: undefined }
      return yield* planTask({ ...e, host: { ...hostOf(64, 64, false), gpus: Effect.succeed([gpu]) } }, request)
    })
    return run(Effect.scoped(planned))
  }
  const best = async (task: string, gib: number) => (await planFor(task, gib)).bestModelId
  expect(await best("chat", 8)).toBe(BEST)
  if (!hasGpu) return
  expect(await best("image-edit", 8)).toBeNull()
  expect(await best("image-edit", 24)).toStartWith("juggernaut")
  // The plan is an estimate, so the model can still be chosen.
  const edit = (await planFor("image-edit", 12)).models.find((m) => m.modelId.startsWith("juggernaut"))
  expect([edit?.exceedsGpu, edit?.reasons]).toEqual([true, []])
  // Placement keeps some of the GPU free, so a model just under its size doesn't all fit.
  const chat = (await planFor("chat", 4)).models.find((m) => m.modelId.startsWith("qwen3.5-4b"))
  expect([chat?.gpuMemoryGiB, chat?.exceedsGpu]).toEqual([4, true])
})

test("a model that system memory can't hold isn't offered, whatever the GPU holds", async () => {
  const gpu = nvidiaGpu(0, { freeBytes: 24 * 2 ** 30, totalBytes: 24 * 2 ** 30 })
  const cli = box.noRoot({ ...hostOf(16, 14, false), gpus: Effect.succeed([gpu]) })
  const plan = await cli.json("models recommend --task chat")
  expect(plan.bestModelId).toStartWith("qwen3.5-4b")
  const large = plan.models.find((m: { modelId: string }) => m.modelId === "qwen3.8-27b-q4_k_m")
  expect(large.reasons).toEqual(["system_capacity"])
})

test("closing other apps is suggested only where it can help", async () => {
  const say = (gib: number, free: number) =>
    box.noRoot({ ...hostOf(gib, free), reportsPressure: true }).ok("models recommend --task chat")
  const small = await say(8, 4)
  expect(small).toContain("No candidate for chat. None is likely to load")
  expect(small).toContain("qwen3.5-4b-q4_k_m: unlikely_to_load")
  expect(small).not.toMatch(/free_memory|Close other apps/)
  expect(await say(16, 4)).toMatch(/No candidate for chat right now. Too little memory is free.[^]*Close other apps/)
})

test.each([[12, "chat"], [12, "transcription"], ...(hasGpu ? [[16, "image-edit"]] : [])] as Array<[number, string]>)(
  "with %d GiB and no unified memory, a model that is unlikely to load isn't offered for %s",
  async (gib, task) => {
    const plan = await box.noRoot(hostOf(gib, gib, false)).json(`models recommend --task ${task}`)
    expect(plan).toMatchObject({ status: "no_match", recommendedModelId: null, bestModelId: null })
    expect(plan.models.map((m: { reasons: Array<string> }) => m.reasons)).toContainEqual(["unlikely_to_load"])
  }
)

test("recommend names the best model once, and says when other apps must close", async () => {
  const say = (free: number, gib = 64) => box.noRoot(hostOf(gib, free)).ok("models recommend --task chat")
  expect(await say(20)).toMatch(
    /Quick start for chat: [^]*Best for this computer, [^]*Close other apps before you use it/
  )
  expect(await say(16, 16)).toContain("Quick start and best for this computer")
})

test.skipIf(hasGpu).each(["speech", "image", "image-edit"])(
  "without a GPU, nothing is recommended for %s, and the plan says why",
  async (task) => {
    const plan = await box.noRoot(roomyHost()).json(`models recommend --task ${task}`)
    expect(plan).toMatchObject({ status: "no_match", recommendedModelId: null })
    for (const { reasons } of plan.models) expect(reasons).toContain("no_backend")
  }
)

test.skipIf(!hasGpu)("a model whose chosen backend is gone is never recommended", async () => {
  const cli = await box.root(roomyHost(true))
  const plan = () => cli.json("models recommend --task speech")
  const { recommendedModelId, models } = await plan()
  expect(models).toContainEqual(expect.objectContaining({ modelId: recommendedModelId, backendId: "tts-server" }))
  const device = await run(deviceId({}))
  await cli.store((st) => st.setBackendChoice(recommendedModelId, device, "a-removed-backend", ""))
  expect(await plan()).toMatchObject({
    ...{ status: "no_match", recommendedModelId: null },
    models: expect.arrayContaining([expect.objectContaining({ backendId: null, reasons: ["no_backend"] })])
  })
  const ofKind = await cli.json("models recommend --kind tts")
  expect(ofKind.models.map((m: { id: string }) => m.id)).not.toContain(recommendedModelId)
})

test("a plan says what it could not check", async () => {
  const cli = box.noRoot(roomyHost(false))
  const split = await cli.json("models recommend --task embeddings --max-weights-mb 1000")
  expect(split).toMatchObject({ recommendedModelId: "qwen3-embedding-0.6b-q8_0" })
  expect(split.unchecked).toContain("memory_admission")
  const coding = "models recommend --task coding --api"
  expect((await cli.json(`${coding} responses`)).unchecked).toContain("client_compatibility")
  expect(await cli.json(`${coding} responses-stateful`)).toMatchObject({
    ...{ status: "unsupported_api", bestModelId: null, bestFreeFirstBytes: null }
  })
})

test.each([
  `--task embeddings --model ${CHAT}`,
  "--task chat --kind llm",
  "--task toString",
  "--api responses",
  "--task coding --max-weights-mb=-1"
])("models recommend %s is bad input", (flags) => box.noRoot().refused("", `models recommend ${flags}`))

test("provision needs a pinned, eligible model, and leaves the chat default to a specialist", async () => {
  const cli = box.noRoot(roomyHost())
  const provision = "models provision --task embeddings"
  const { changes } = await cli.json(provision)
  expect(changes.previousDefault).toBeTruthy()
  expect(changes.nextDefault).toBe(changes.previousDefault)
  await cli.refused("pin --model", `${provision} --apply`)
  await cli.refused("No eligible candidate", `${provision} --model ${changes.select} --max-weights-mb 0 --apply`)
  expect(existsSync(cli.dir)).toBe(false)
})

test("provision verifies the files it has, saves the default, and can be repeated offline", async () => {
  const cli = await box.root(roomyHost())
  const weights = await tinyChat(cli.dir, "tiny-chat")
  await cli.refused("--task chat", "models provision --task coding --model tiny-chat")
  await cli.refused("library import", "models recommend --task chat --model outside-catalog")
  const provision = "models provision --task chat --model tiny-chat --max-weights-mb 0 --apply"
  const plan = await cli.json("models recommend --task chat --model tiny-chat")
  expect(plan.unchecked).toContain("backend")
  for (let i = 0; i < 2; i++) expect(await cli.json(provision)).toMatchObject({ verified: true })
  expect(await cli.ok("config show")).toContain('activeLlmModel = "tiny-chat"')
  writeFileSync(weights, "oops")
  expect((await cli.run(provision)).out).toContain("weight budget")
  expect(readFileSync(weights, "utf8")).toBe("oops")
})

test.each(["reset", "uninstall"])("%s says what it would delete, and needs --yes", async (action) => {
  const cli = await box.root()
  const removed = action === "uninstall" ? cli.dir : cli.db
  expect(await cli.json(`${action} --dry-run`)).toMatchObject({
    ...{ recursive: action === "uninstall", remove: expect.arrayContaining([removed]) }
  })
  await cli.refused("--dry-run or --yes", `${action} --dry-run --yes`)
  await cli.refused("Re-run with --yes", action)
  await cli.ok("config show")
})

test("usage is cleared only with --yes", async () => {
  const cli = await box.root()
  await cli.refused("Re-run with --yes", "usage clear")
  await cli.ok("usage clear --yes")
})

test.each(["reset --yes", "uninstall --yes", "models remove-weights qwen3-embedding-4b-q4_k_m --yes"])(
  "%s waits for the operation that has the root",
  async (command) => {
    const cli = await box.root()
    let done = false
    const { running, waited } = await run(
      withOperation(
        cli.dir,
        "another operation",
        Effect.promise(async () => {
          const running = cli.ok(command).finally(() => (done = true))
          await sleep(1000)
          return { running, waited: !done }
        })
      )
    )
    await running
    expect(waited).toBe(true)
  }
)

test("a default that changed while a model was installed is not replaced", async () => {
  const cli = await box.root(roomyHost())
  await tinyChat(cli.dir, "tiny-chat")
  const plan = { modelId: "tiny-chat", kind: "llm", replacesDefault: "a-former-default", startsService: false } as const
  const selecting = Effect.gen(function* () {
    const e = yield* openEnv(cli.dir)
    const { selected } = yield* provisionModel({ ...e, store: storeOf(e) }, { ...plan, weightBudget: 0 }, () => {})
    return yield* selected
  })
  expect((await run(Effect.flip(Effect.scoped(selecting)))).message).toContain("Default changed during installation")
})

test("remove-weights previews an unselected model's files, and protects a selected one's", async () => {
  const cli = await box.root()
  const id = "qwen3-embedding-4b-q4_k_m"
  const { filename, expectedSizeBytes } = catalogFile(id)
  const file = join(cli.dir, "models", "llm", filename)
  writeFileSync(file, "")
  truncateSync(file, expectedSizeBytes)
  expect(await cli.json(`models remove-weights ${id}`)).toMatchObject({ bytes: expectedSizeBytes, applied: false })
  expect(existsSync(file)).toBe(true)
  await cli.refused("Cannot remove weights", `models remove-weights ${CHAT} --yes`)
  expect(await cli.json(`models remove-weights ${id} --yes`)).toMatchObject({ applied: true })
  expect(existsSync(file)).toBe(false)
})
