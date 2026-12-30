// Starts a built server the way the gateway does, and checks that it answers only the gateway's key.
// whisper-server also transcribes a recording: on the CPU, or with --vulkan on a Vulkan device. With --vulkan
// tts-server must put its projector on the device it is told, not on the first.
//   bun scripts/runtimes/smoke-server.ts <whisper-server|sd-server|tts-server> <binary> [--vulkan]
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { catalogArtifact, downloadVerified, writeHollowModel } from "./lib/hollow-model"

const SPEECH = {
  url: "https://raw.githubusercontent.com/ggml-org/whisper.cpp/23ee03506a91ac3d3f0071b40e66a430eebdfa1d/samples/jfk.wav",
  sha256: "59dfb9a4acb36fe2a2affc14bacbee2920ff435cb13cc314a08c13f66ba7860e",
  says: /ask what you can do for your country/i
}
const PORT = "29290"
const ADDRESS = `http://127.0.0.1:${PORT}`
const KEY = "smoke-test-key"
const START_LIMIT_MS = 120_000

const [name, binary, ...options] = Bun.argv.slice(2)
if (!name || !binary) throw new Error("Expected a server name and its binary.")
const vulkan = options.includes("--vulkan")
const directory = await mkdtemp(join(tmpdir(), "localbase-smoke-"))
const inDirectory = (file: string) => join(directory, file)

interface Server {
  readonly args: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string>>
  readonly health: string
  readonly check?: (log: string) => Promise<void>
}

const whisper = async (): Promise<Server> => {
  const { url, sha256 } = await catalogArtifact("stt/whisper-base-q8_0", "ggml-base-q8_0.bin")
  await Bun.write(inDirectory("model.bin"), await downloadVerified(url, sha256))
  const speech = await downloadVerified(SPEECH.url, SPEECH.sha256)
  return {
    args: ["--model", inDirectory("model.bin"), "--host", "127.0.0.1", "--port", PORT, ...(vulkan ? [] : ["--no-gpu"])],
    health: "/health",
    check: async (log) => {
      assert.equal(/using Vulkan\d+ backend/.test(log), vulkan, "whisper-server chose the wrong device")
      const body = new FormData()
      body.append("file", new Blob([speech]), "speech.wav")
      const started = performance.now()
      const response = await fetch(`${ADDRESS}/inference`, {
        method: "POST",
        body,
        headers: authorized(KEY),
        timeout: false
      })
      const { text } = (await response.json()) as { text: string }
      console.log(`${text.trim()} (${Math.round(performance.now() - started)} ms)`)
      assert.match(text.replace(/\s+/g, " "), SPEECH.says)
    }
  }
}

// One tensor is enough for sd-server to take a file for an LTX model.
const refusesLtxWithoutTokenizer = async () => {
  const tensor = "model.diffusion_model.adaln_single.emb.timestep_embedder.linear_1.bias"
  const header = Buffer.from(JSON.stringify({ [tensor]: { dtype: "F32", shape: [1], data_offsets: [0, 4] } }))
  const length = Buffer.alloc(8)
  length.writeBigUInt64LE(BigInt(header.length))
  await Bun.write(inDirectory("ltx.safetensors"), Buffer.concat([length, header, Buffer.alloc(4)]))
  const child = Bun.spawnSync([resolve(binary), "-m", inDirectory("ltx.safetensors"), "--listen-port", "29291"], {
    timeout: START_LIMIT_MS
  })
  assert.match(String(child.stdout) + String(child.stderr), /LTX requires an external Gemma tokenizer\.json/)
  assert.ok(child.exitCode, "sd-server started with an LTX model and no tokenizer")
}

const sd = async (): Promise<Server> => {
  const model = {
    catalogEntry: "image/dreamshaper-8-lcm",
    file: "DreamShaper8_LCM.safetensors",
    headerBytes: 154_728,
    headerSha256: "299205266e4aba3ad77f6c7d8fdc2c14a628e93d426f0526b7168686e7372238"
  }
  await writeHollowModel(model, inDirectory(model.file))
  return {
    args: ["-m", inDirectory(model.file), "--listen-ip", "127.0.0.1", "--listen-port", PORT],
    health: "/",
    check: async () => {
      const { samplers, schedulers } = (await fetch(`${ADDRESS}/sdcpp/v1/capabilities`, {
        headers: authorized(KEY)
      }).then((response) => response.json())) as Record<"samplers" | "schedulers", ReadonlyArray<string>>
      const names = [...samplers, ...schedulers]
      assert.ok(names.includes("euler") && names.includes("discrete"), names.join(" "))
      const removed = [
        { name: "beta", native: "scheduler", sdapi: "scheduler" },
        { name: "bong_tangent", native: "scheduler", sdapi: "scheduler" },
        { name: "res_2s", native: "sample_method", sdapi: "sampler_name" },
        { name: "euler_cfg_pp", native: "sample_method", sdapi: "sampler_name" },
        { name: "euler_a_cfg_pp", native: "sample_method", sdapi: "sampler_name" }
      ]
      const requests = removed.flatMap(({ name, native, sdapi }) => {
        assert.ok(!names.includes(name), names.join(" "))
        const sample_params = { [native]: name }
        const inPrompt = `a cat <sd_cpp_extra_args>${JSON.stringify({ sample_params })}</sd_cpp_extra_args>`
        return [
          { name, path: "/sdcpp/v1/img_gen", body: { prompt: "a cat", sample_params } },
          { name, path: "/sdapi/v1/txt2img", body: { prompt: "a cat", [sdapi]: name } },
          { name, path: "/sdapi/v1/txt2img", body: { prompt: inPrompt } },
          { name, path: "/v1/images/generations", body: { prompt: inPrompt } }
        ]
      })
      for (const { name, path, body } of requests) {
        const response = await fetch(ADDRESS + path, {
          method: "POST",
          body: JSON.stringify(body),
          headers: { ...authorized(KEY), "Content-Type": "application/json" }
        })
        assert.equal(response.status, 400, path)
        assert.match(await response.text(), new RegExp(`the ${name} \\w+ is not in this build`), path)
      }
      await refusesLtxWithoutTokenizer()
    }
  }
}

const tts = async (): Promise<Server> => {
  const catalogEntry = "tts/qwen3-tts-1.7b-base-q4_k_m"
  const talker = {
    catalogEntry,
    file: "Qwen3-TTS-12Hz-1.7B-Base-Q4_K_M.gguf",
    headerBytes: 10_000_000,
    headerSha256: "d7a41cae12005bf13ef970c3523e0b560ffe6e9e1828ddf269792700a9c7bd18"
  }
  const projector = {
    catalogEntry,
    file: "mmproj-Qwen3-TTS-12Hz-1.7B-Base-Q8_0.gguf",
    headerBytes: 1_000_000,
    headerSha256: "cd6160ac788daf7bbb2870ba65ebdea57cc7b6fd2681aafc8dd6e88c36ba7866"
  }
  await writeHollowModel(talker, inDirectory(talker.file))
  await writeHollowModel(projector, inDirectory(projector.file))
  const models = ["-m", inDirectory(talker.file), "-mm", inDirectory(projector.file)]
  const args = ["--host", "127.0.0.1", "--port", PORT, "--offline", ...models, "-c", "512", "--no-repack"]
  if (!vulkan) return { args, health: "/health" }
  return {
    args: [...args, "--device", "Vulkan0", "-lv", "4"],
    // The one device, listed twice.
    env: { GGML_VK_VISIBLE_DEVICES: "0,0", MTMD_BACKEND_DEVICE: "Vulkan1" },
    health: "/health",
    check: async (log) => {
      assert.equal(/CLIP using (\w+) backend/.exec(log)?.[1], "Vulkan1", "the projector is on the wrong device")
    }
  }
}

const servers: Record<string, () => Promise<Server>> = {
  "whisper-server": whisper,
  "sd-server": sd,
  "tts-server": tts
}
const authorized = (key: string) => ({ Authorization: `Bearer ${key}` })

try {
  const prepare = servers[name]
  if (!prepare) throw new Error(`There is no smoke test for ${name}.`)
  const server = await prepare()
  const log = inDirectory("server.log")
  const child = Bun.spawn([resolve(binary), ...server.args], {
    stdin: "ignore",
    stdout: Bun.file(log),
    stderr: Bun.file(log),
    // Naming a device makes ggml accept the software one that Mesa provides.
    env: {
      ...process.env,
      LOCALBASE_BACKEND_KEY: KEY,
      ...(vulkan ? { GGML_VK_VISIBLE_DEVICES: "0" } : {}),
      ...server.env
    }
  })
  const status = (init: RequestInit = {}) => fetch(ADDRESS + server.health, init).then((response) => response.status)
  try {
    const deadline = Date.now() + START_LIMIT_MS
    const ready = () => status({ headers: authorized(KEY) }).catch(() => 0)
    while ((await ready()) !== 200) {
      assert.equal(child.exitCode, null, `${name} stopped with ${child.exitCode}`)
      assert.ok(Date.now() < deadline, `${name} did not start in time`)
      await Bun.sleep(200)
    }
    assert.equal(await status(), 401, "a request with no key")
    assert.equal(await status({ headers: authorized("another-key") }), 401, "a request with another key")
    assert.equal(await status({ method: "OPTIONS", headers: { Origin: "https://example.com" } }), 401, "a preflight")
    await server.check?.(await Bun.file(log).text())
    console.log(`${name} starts and answers only its key.`)
  } catch (error) {
    console.error(await Bun.file(log).text())
    throw error
  } finally {
    child.kill("SIGKILL")
    await child.exited
  }
} finally {
  await rm(directory, { recursive: true, force: true })
}
