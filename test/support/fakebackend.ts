// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A stand-in for llama-server, whisper-server, sd-server and tts-server, compiled by test/fixture.ts
 * into the executable the runtime spawns. It takes their flags and ignores those it does not need.
 *
 * Environment:
 * - FAKE_FAIL_MODEL=<substring> exits during startup when the model path contains it.
 * - FAKE_FAIL_FILE=<path> exits during startup while that file exists.
 * - FAKE_STARTUP_MS delays listening, like a slow model load.
 * - FAKE_DELAY_MS delays each chat completion.
 * - FAKE_IGNORE_TERM ignores SIGTERM and SIGINT.
 * - FAKE_CANCEL_LOG=<path> gets a "cancelled" line when a client leaves a slow or stalled answer.
 * - FAKE_CHAT_LOG=<path> gets each chat's body and traceparent header as one JSON line.
 * - FAKE_TOOL_CALLS makes every chat model one that calls tools.
 * - FAKE_VIDEO_LOG=<path> gets each submitted video job's body as one JSON line.
 * - FAKE_PLACEMENT_BUG=cuda0 reports the first expert tensor on CUDA0.
 * - FAKE_COMPUTE_MIB sets the reported CUDA0 compute buffer (100).
 * - FAKE_NO_GPU_LINES reports no devices and no offload, as a CPU-only build does.
 *
 * A request's text selects a failure. "fake:die" (chat message, embeddings input, decision state,
 * image prompt, speech input or transcription prompt) exits before answering, "fake:die-body" halfway
 * through the answer, and "fake:die-saying" after printing a reason to stderr. The other controls are
 * beside the route that reads them.
 */
import { existsSync } from "node:fs"
import { chat, embeddings } from "./fakebackend/chat.ts"
import { decisions } from "./fakebackend/decisions.ts"
import { images, speech, transcription } from "./fakebackend/media.ts"
import { placementLines } from "./fakebackend/placement.ts"
import { type Handler, say, stringify, text } from "./fakebackend/wire.ts"
import { videoJob, videoSubmit } from "./fakebackend/video.ts"

let host = "127.0.0.1"
let port = "8080"
let model = ""
let gpuLayers = -1
let cpuMoE = 0
let verbosity = 3
const args = process.argv.slice(2)
for (let i = 0; i < args.length; i++) {
  const flag = args[i]
  if (flag === "--localbase-capabilities") {
    // What Linux asks of an sd-server before running it.
    console.log("localbase-sd-gpu-pci-v1")
    process.exit(0)
  }
  if (flag === "--help") process.exit(0)
  if (flag === "--host" || flag === "--listen-ip") host = args[++i]!
  else if (flag === "--port" || flag === "--listen-port") port = args[++i]!
  else if (flag === "--diffusion-model" || flag === "-m") model = args[++i]!
  else if (flag === "-lv") verbosity = Number(args[++i])
  else if (flag === "-ngl") gpuLayers = Number(args[++i])
  else if (flag === "--n-cpu-moe") cpuMoE = Number(args[++i])
}

// llama-server prints the placement lines only from verbosity 4; its default is 3.
if (verbosity >= 4) placementLines(model, gpuLayers, cpuMoE)
if (process.env["FAKE_IGNORE_TERM"]) {
  process.on("SIGTERM", () => {})
  process.on("SIGINT", () => {})
}
const startupMs = Number(process.env["FAKE_STARTUP_MS"] ?? 0)
if (startupMs > 0) await Bun.sleep(startupMs)

const refuse = (...reason: Array<string>) => {
  say(`fake: ${reason.join(" ")}`)
  process.exit(3)
}
const failModel = process.env["FAKE_FAIL_MODEL"]
if (failModel && model.includes(failModel)) refuse("refusing to load", model)
const failFile = process.env["FAKE_FAIL_FILE"]
if (failFile && existsSync(failFile)) refuse("refusing to start while", failFile, "exists")

const answer = (value: unknown) => text(stringify(value))
const name = model.slice(model.lastIndexOf("/") + 1)
const props: Handler = () =>
  answer({
    model_path: model,
    build_info: "fake",
    chat_template: "{% if tools %}{{ tools }}{% endif %}<think>",
    modalities: { vision: false },
    chat_template_caps: { supports_tool_calls: name.includes("tools") || Boolean(process.env["FAKE_TOOL_CALLS"]) }
  })

const routes: Record<string, Handler> = {
  "GET /health": () => text('{"status":"ok"}'),
  "GET /": () => text("ok"),
  "GET /props": props,
  "POST /v1/chat/completions": chat(name),
  "POST /v1/embeddings": embeddings(name),
  "POST /v1/systemone": decisions(name),
  "POST /v1/images/generations": images.generate,
  "POST /v1/images/edits": images.edit,
  "POST /v1/generate": speech,
  "POST /inference": transcription,
  "POST /sdcpp/v1/vid_gen": videoSubmit
}

try {
  Bun.serve({
    hostname: host,
    port: Number(port),
    // A stalled or slow answer stays open for as long as the client does.
    idleTimeout: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url)
      const method = request.method === "HEAD" ? "GET" : request.method
      const job = method === "GET" ? /^\/sdcpp\/v1\/jobs\/([^/]+)$/.exec(pathname)?.[1] : undefined
      const handler = job !== undefined ? videoJob(job) : routes[`${method} ${pathname}`]
      return handler === undefined ? text("404 page not found\n", 404) : handler(request)
    }
  })
} catch (error) {
  say(String(error))
  process.exit(1)
}
