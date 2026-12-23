// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// The launch arguments of sd-server, and what the programs behind media runtimes are asked.
import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { join } from "node:path"
import { videoRefusal, videoRunsAnywhere } from "../../src/catalog/spec.ts"
import { GIB } from "../../src/memory/estimate.ts"
import { LaunchError } from "../../src/runtime/errors.ts"
import { helpText } from "../../src/runtime/hostPlacement.ts"
import { requireSdGPUContract } from "../../src/runtime/image.ts"
import { type SdVideoPlan, sdVideoArgs, videoEligible } from "../../src/runtime/video.ts"
import { setEnv } from "../effects.ts"
import { catalog, tempDir } from "./llmtest.ts"

/** Speech to video with every option, on a GPU with its own memory. */
const everyOption: SdVideoPlan = {
  ...{ mode: "s2v", decoderKind: "vae", diffusion: "/m/diffusion.gguf", textEncoder: "/m/t5xxl.gguf" },
  ...{ decoder: "/m/vae.safetensors", audioEncoder: "/m/wav2vec2.safetensors" },
  ...{ cpuOffload: true, flashAttention: true, vaeConvDirect: false, discrete: true, acceleratorBytes: 8 * GIB },
  ...{ host: "127.0.0.1", port: 8091 }
}
const textOnly = { mode: "t2v", decoderKind: "tae", audioEncoder: "", vaeConvDirect: true, discrete: false } as const

const MODELS = "--diffusion-model /m/diffusion.gguf --t5xxl /m/t5xxl.gguf"
const LISTEN = "--listen-ip 127.0.0.1 --listen-port 8091"

test.each<[string, Partial<SdVideoPlan>, string]>([
  [
    "every option",
    {},
    `${MODELS} --vae /m/vae.safetensors --audio-encoder /m/wav2vec2.safetensors --offload-to-cpu --diffusion-fa ${LISTEN} --max-vram 8`
  ],
  [
    "text only on unified memory",
    textOnly,
    `${MODELS} --tae /m/vae.safetensors --offload-to-cpu --diffusion-fa --vae-conv-direct ${LISTEN}`
  ],
  [
    "half a GiB",
    { ...textOnly, cpuOffload: false, discrete: true, acceleratorBytes: 6.5 * GIB },
    `${MODELS} --tae /m/vae.safetensors --diffusion-fa --vae-conv-direct ${LISTEN} --max-vram 6.5`
  ]
])("sd-server's video arguments with %s", (_, over, args) => {
  expect(sdVideoArgs({ ...everyOption, ...over }).join(" ")).toBe(args)
})

test.skipIf(process.env["LOCALBASE_SD_SERVER_BINARY"] === undefined)("sd-server accepts the video arguments", () => {
  const status = (...more: Array<string>) =>
    spawnSync(process.env["LOCALBASE_SD_SERVER_BINARY"]!, [...sdVideoArgs(everyOption), ...more, "--help"]).status
  expect(status()).toBe(0)
  expect(status("--not-an-argument-of-sd-server")).not.toBe(0)
})

test("a video model that cannot run here is refused with what it needs", async () => {
  const topology = { unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 48 * GIB }
  const onAMac = process.platform === "darwin" && process.arch === "arm64"
  const videos = (await catalog()).all().filter((spec) => spec.videoRuntime !== undefined)
  expect(videos.length).toBeGreaterThan(0)
  for (const spec of videos) {
    const message = `${spec.modelId}: ${videoRefusal(spec)}`
    const refusal = new LaunchError({ code: "model_hardware_ineligible", message })
    expect(videoEligible(spec, true, topology)).toEqual(onAMac && videoRunsAnywhere(spec) ? undefined : refusal)
  }
})

test.each([
  ["for its GPU support", requireSdGPUContract],
  ["for its help", helpText]
])("a program asked %s does not get the gateway's credentials", (_, ask) => {
  const dir = tempDir()
  const [program, dump] = [join(dir, "program"), join(dir, "env.txt")]
  fs.writeFileSync(program, '#!/bin/sh\n/usr/bin/env > "$ENV_DUMP"\n', { mode: 0o700 })
  setEnv({ ENV_DUMP: dump, HF_TOKEN: "planted-token", LOCALBASE_API_KEY: "planted-key" })
  ask(program)
  const environment = fs.readFileSync(dump, "utf8")
  expect(environment).not.toContain("planted-")
  expect(environment).toContain("ENV_DUMP=")
})
