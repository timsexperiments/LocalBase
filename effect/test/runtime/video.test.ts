// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/runtime video_args_test.go, video_refusal_test.go, adapters_test.go and
// backend_env_test.go TestAskingABackendsProgramKeepsCredentialsBack: the media launch arguments.
import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { join } from "node:path"
import { ADAPTERS, startable } from "../../src/backends/definition.ts"
import { videoRefusal, videoRunsAnywhere } from "../../src/catalog/spec.ts"
import { GIB } from "../../src/memory/estimate.ts"
import { LaunchError } from "../../src/runtime/errors.ts"
import { hasFlag } from "../../src/runtime/hostPlacement.ts"
import { requireSdGPUContract } from "../../src/runtime/image.ts"
import { type SdVideoPlan, sdVideoArgs, videoEligible } from "../../src/runtime/video.ts"
import { catalog, tempDir, withEnv } from "./llmtest.ts"

const DIR = "/tmp/localbase-video-launch-contract/"

/** The launch the TS sd-video-launch-contract checked: S2V, every option, a discrete 12 GiB GPU, 8 GiB demand. */
const contractPlan = (): SdVideoPlan => ({
  mode: "s2v",
  decoderKind: "vae",
  diffusion: `${DIR}diffusion.gguf`,
  textEncoder: `${DIR}t5xxl.gguf`,
  decoder: `${DIR}vae.safetensors`,
  audioEncoder: `${DIR}wav2vec2.safetensors`,
  cpuOffload: true,
  flashAttention: true,
  vaeConvDirect: false,
  host: "127.0.0.1",
  port: 8091,
  discrete: true,
  acceleratorBytes: 8 * GIB
})

test("TestSDVideoArgs", () => {
  expect(sdVideoArgs(contractPlan())).toEqual([
    "--diffusion-model",
    `${DIR}diffusion.gguf`,
    "--t5xxl",
    `${DIR}t5xxl.gguf`,
    "--vae",
    `${DIR}vae.safetensors`,
    "--audio-encoder",
    `${DIR}wav2vec2.safetensors`,
    "--offload-to-cpu",
    "--diffusion-fa",
    "--listen-ip",
    "127.0.0.1",
    "--listen-port",
    "8091",
    "--max-vram",
    "8"
  ])
  // T2V on unified memory with a TAE decoder: no audio encoder, no --max-vram.
  expect(
    sdVideoArgs({
      ...contractPlan(),
      mode: "t2v",
      decoderKind: "tae",
      audioEncoder: "",
      vaeConvDirect: true,
      discrete: false
    })
  ).toEqual([
    "--diffusion-model",
    `${DIR}diffusion.gguf`,
    "--t5xxl",
    `${DIR}t5xxl.gguf`,
    "--tae",
    `${DIR}vae.safetensors`,
    "--offload-to-cpu",
    "--diffusion-fa",
    "--vae-conv-direct",
    "--listen-ip",
    "127.0.0.1",
    "--listen-port",
    "8091"
  ])
  // A fractional accelerator demand is written as JS writes the number.
  expect(sdVideoArgs({ ...contractPlan(), acceleratorBytes: 6 * GIB + GIB / 2 }).at(-1)).toBe("6.5")
})

// A pinned sd-server must accept the contract plan's arguments and refuse one it doesn't know.
test.skipIf(process.env["LOCALBASE_SD_SERVER_BINARY"] === undefined)("TestSDServerAcceptsVideoArgs", () => {
  const bin = process.env["LOCALBASE_SD_SERVER_BINARY"]!
  const args = sdVideoArgs(contractPlan())
  expect(spawnSync(bin, [...args, "--help"]).status).toBe(0)
  expect(spawnSync(bin, [...args, "--localbase-video-launch-contract-invalid", "--help"]).status).not.toBe(0)
})

test("TestVideoEligibleRefusesWithWhatTheTargetsSay", async () => {
  const cat = await catalog()
  const topo = { unified: true, systemCapacity: 64 * GIB, gpuWorkingSetBytes: 48 * GIB }
  const onAMac = process.platform === "darwin" && process.arch === "arm64"
  let seen = 0
  for (const spec of cat.all()) {
    if (spec.videoRuntime === undefined) continue
    seen++
    const err = videoEligible(spec, true, topo)
    if (err === undefined) {
      expect([spec.modelId, onAMac && videoRunsAnywhere(spec)]).toEqual([spec.modelId, true])
      continue
    }
    expect([spec.modelId, onAMac && videoRunsAnywhere(spec)]).toEqual([spec.modelId, false])
    expect(err).toBeInstanceOf(LaunchError)
    const launch = err as LaunchError
    expect(launch.code).toBe("model_hardware_ineligible")
    expect(launch.message).toBe(`${spec.modelId}: ${videoRefusal(spec)}`)
    expect(launch.message).not.toContain("NVIDIA")
    expect(launch.message).not.toContain("Linux")
  }
  expect(seen).toBeGreaterThan(0)
})

// The listing and the start agree: an adapter called startable has a start path, and one that is
// not has none.
test("TestStartableAdaptersHaveARunner", () => {
  const source = ["service.ts", "llm.ts"]
    .map((f) => fs.readFileSync(join(import.meta.dir, "../../src/runtime", f), "utf8"))
    .join("\n")
  for (const a of ADAPTERS) {
    const has = source.includes(`case "${a}"`) || source.includes(`adapter === "${a}"`)
    expect([a, has]).toEqual([a, startable(a)])
  }
})

/** A program that writes the environment it was given to a file. */
const envDumper = () => {
  const dir = tempDir()
  const bin = join(dir, "dump")
  const out = join(dir, "env.txt")
  fs.writeFileSync(bin, '#!/bin/sh\n/usr/bin/env > "$ENV_DUMP"\n', { mode: 0o700 })
  return { bin, out, env: { ENV_DUMP: out, HF_TOKEN: "planted-token", LOCALBASE_API_KEY: "planted-key" } }
}

const checkEnvDump = (out: string) => {
  const b = fs.readFileSync(out, "utf8")
  expect(b).not.toContain("planted-")
  expect(b).toContain("ENV_DUMP=")
}

test("TestAskingABackendsProgramKeepsCredentialsBack: the image contract", async () => {
  const { bin, out, env } = envDumper()
  await withEnv(env, async () => void requireSdGPUContract(bin))
  checkEnvDump(out)
})

test("TestAskingABackendsProgramKeepsCredentialsBack: a flag in the help", async () => {
  const { bin, out, env } = envDumper()
  await withEnv(env, async () => void hasFlag(bin, "--anything"))
  checkEnvDump(out)
})
