// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A stand-in for llama-server, whisper-server, sd-server and tts-server, compiled by test/fixture.ts
 * into the executable the runtime spawns. It takes their flags and ignores those it does not need.
 *
 * It answers only a request with its launch's secret: the bearer key it was given, or --request-path before
 * the path. llama-server leaves /health open.
 *
 * Environment. The names start with GGML_ because a backend gets nothing it isn't known to need:
 * - GGML_FAKE_FAIL_MODEL=<substring> exits during startup when the model path contains it.
 * - GGML_FAKE_FAIL_FILE=<path> exits during startup while that file exists.
 * - GGML_FAKE_STARTUP_MS delays listening, like a slow model load.
 * - GGML_FAKE_START_LOG=<path> gets a line with the model file's name each time a backend starts.
 * - GGML_FAKE_DELAY_MS delays each chat completion.
 * - GGML_FAKE_IGNORE_TERM ignores SIGTERM and SIGINT.
 * - GGML_FAKE_CANCEL_LOG=<path> gets a "cancelled" line when a client leaves a slow or stalled answer.
 * - GGML_FAKE_CHAT_LOG=<path> gets each chat's body and traceparent header as one JSON line.
 * - GGML_FAKE_TOOL_CALLS makes every chat model one whose template has tools.
 * - GGML_FAKE_USES_TOOLS makes every chat model call the first tool it is offered, with a garbled number.
 * - GGML_FAKE_TOKENS is how many tokens it says it has read, 100 unless set.
 * - GGML_FAKE_VIDEO_LOG=<path> gets each submitted video job's body as one JSON line.
 * - GGML_FAKE_TRANSCRIPTION_LOG=<path> gets each transcription's text fields as one JSON line.
 * - GGML_FAKE_USAGE is what it answers to --help, in place of whisper-server's options for speech.
 * - GGML_FAKE_PLACEMENT_BUG=cuda0 reports the first expert tensor on CUDA0.
 * - GGML_FAKE_COMPUTE_MIB sets the reported CUDA0 compute buffer (100).
 * - GGML_FAKE_GPUS=<name>@<pci>,... are the Vulkan GPUs it lists, can be told to use and says it uses.
 * - GGML_FAKE_CAPABILITIES is what it answers to --localbase-capabilities.
 * - GGML_FAKE_NO_GPU_LINES reports no devices and no offload, as a CPU-only build does.
 *
 * A request's text selects a failure. "fake:die" (chat message, embeddings input, decision state,
 * image prompt, speech input or transcription prompt) exits before answering, "fake:die-body" halfway
 * through the answer, and "fake:die-saying" after printing a reason to stderr. The other controls are
 * beside the route that reads them.
 */
import { existsSync } from "node:fs"
import { chat, embeddings } from "./fakebackend/chat.ts"
import { decisions } from "./fakebackend/decisions.ts"
import { images, speech, transcription, WHISPER_USAGE } from "./fakebackend/media.ts"
import { placementLines } from "./fakebackend/placement.ts"
import { appendLine, type Handler, say, stringify, text } from "./fakebackend/wire.ts"
import { videoJob, videoSubmit } from "./fakebackend/video.ts"

const gpus = (process.env["GGML_FAKE_GPUS"] ?? "").split(",").flatMap((gpu, i) => {
  const [name, pci] = gpu.split("@")
  return pci === undefined ? [] : [{ device: `Vulkan${i}`, name, pci }]
})
let gpu = gpus[0]
let host = "127.0.0.1"
let port = "8080"
let model = ""
let requestPath = ""
let gpuLayers = -1
let cpuMoE = 0
let verbosity = 3
const args = process.argv.slice(2)
for (let i = 0; i < args.length; i++) {
  const flag = args[i]
  if (flag === "--localbase-capabilities") {
    console.log(process.env["GGML_FAKE_CAPABILITIES"] ?? "")
    process.exit(0)
  }
  if (flag === "--help") {
    console.log(process.env["GGML_FAKE_USAGE"] ?? WHISPER_USAGE)
    process.exit(0)
  }
  if (flag === "--list-devices") {
    console.log("Available devices:")
    for (const { device, name } of gpus) console.log(`  ${device}: ${name} (12288 MiB, 11899 MiB free)`)
    process.exit(0)
  }
  if (flag === "--device" || flag === "--require-gpu-pci") {
    const asked = args[++i]!
    gpu = gpus.find(({ device, pci }) => asked === device || asked === pci)
    if (gpu === undefined && asked !== "none") {
      say(
        flag === "--device"
          ? `error: no GPU is ${asked}`
          : "error: --require-gpu-pci requires exactly one matching discrete Vulkan GPU"
      )
      process.exit(1)
    }
  }
  if (flag === "--model" && args[i + 1] === "") process.exit(3)
  if (flag === "--host" || flag === "--listen-ip") host = args[++i]!
  else if (flag === "--port" || flag === "--listen-port") port = args[++i]!
  else if (flag === "--request-path") requestPath = args[++i]!
  else if (flag === "--diffusion-model" || flag === "-m") model = args[++i]!
  else if (flag === "-lv") verbosity = Number(args[++i])
  else if (flag === "-ngl") gpuLayers = Number(args[++i])
  else if (flag === "--n-cpu-moe") cpuMoE = Number(args[++i])
}

// llama-server prints the placement lines only from verbosity 4; its default is 3.
if (verbosity >= 4) {
  if (gpu !== undefined)
    say(`I llama_prepare_model_devices: using device ${gpu.device} (${gpu.name}) (${gpu.pci}) - 11899 MiB free`)
  placementLines(model, gpuLayers, cpuMoE)
}
if (process.env["GGML_FAKE_IGNORE_TERM"]) {
  process.on("SIGTERM", () => {})
  process.on("SIGINT", () => {})
}
const startupMs = Number(process.env["GGML_FAKE_STARTUP_MS"] ?? 0)
if (startupMs > 0) await Bun.sleep(startupMs)

const refuse = (...reason: Array<string>) => {
  say(`fake: ${reason.join(" ")}`)
  process.exit(3)
}
const failModel = process.env["GGML_FAKE_FAIL_MODEL"]
if (failModel && model.includes(failModel)) refuse("refusing to load", model)
const failFile = process.env["GGML_FAKE_FAIL_FILE"]
if (failFile && existsSync(failFile)) refuse("refusing to start while", failFile, "exists")

const answer = (value: unknown) => text(stringify(value))
const name = model.slice(model.lastIndexOf("/") + 1)
appendLine("GGML_FAKE_START_LOG", name + "\n")
const props: Handler = () =>
  answer({
    model_path: model,
    build_info: "fake",
    chat_template: "{% if tools %}{{ tools }}{% endif %}<think>",
    modalities: { vision: false },
    chat_template_caps: { supports_tool_calls: name.includes("tools") || Boolean(process.env["GGML_FAKE_TOOL_CALLS"]) }
  })

const routes: Record<string, Handler> = {
  "GET /health": () => text('{"status":"ok"}'),
  "GET /": () => text("ok"),
  "GET /props": props,
  "GET /metrics": () =>
    text(`llamacpp:prompt_tokens_total ${process.env["GGML_FAKE_TOKENS"] ?? 100}\nllamacpp:tokens_predicted_total 0\n`),
  "POST /v1/chat/completions": chat(name),
  "POST /v1/embeddings": embeddings(name),
  "POST /v1/systemone": decisions(name),
  "POST /v1/images/generations": images.generate,
  "POST /v1/images/edits": images.edit,
  "POST /v1/generate": speech,
  "POST /inference": transcription(args.includes("--vad")),
  "POST /sdcpp/v1/vid_gen": videoSubmit
}

const llamaKey = process.env["LLAMA_API_KEY"]
const key = llamaKey ?? process.env["LOCALBASE_BACKEND_KEY"] ?? process.env["CRISPASR_API_KEYS"]
/** The path a request asks for, or undefined without the launch's secret. */
const admitted = (request: Request): string | undefined => {
  const { pathname } = new URL(request.url)
  if (requestPath !== "") return pathname.startsWith(`${requestPath}/`) ? pathname.slice(requestPath.length) : undefined
  const open = llamaKey !== undefined && pathname === "/health"
  return open || (key && request.headers.get("authorization") === `Bearer ${key}`) ? pathname : undefined
}

try {
  Bun.serve({
    hostname: host,
    port: Number(port),
    // A stalled or slow answer stays open for as long as the client does.
    idleTimeout: 0,
    fetch: (request) => {
      const pathname = admitted(request)
      if (pathname === undefined) return text("the launch's secret is missing\n", 401)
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
