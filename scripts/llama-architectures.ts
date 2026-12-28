// Writes assets/backends/llama.cpp-architectures.json from the source of the pinned llama.cpp:
// the model types llama-server can run for chat, embeddings or decisions.
// Run it after moving the llama.cpp pins: bun scripts/llama-architectures.ts
import { join } from "node:path"
import manifest from "../assets/runtime/managed-runtime-manifest.json"
import windows from "../src/windows/runtimes.json"

/** Types llama.cpp loads that are not a model for our tasks. Diffusion types are read from the source. */
const EXCLUDED: Readonly<Record<string, ReadonlyArray<string>>> = {
  "projector, not a model": ["clip"],
  "encoder-decoder: llama-server never runs the encoder, so its answers are noise": ["t5"],
  "draft for another model": ["eagle3", "dflash", "gemma4-assistant"],
  "speech or transcription": [
    "wavtokenizer-dec",
    "qwen3tts",
    "pockettts",
    "moshi",
    "zonos3",
    "kokoro",
    "tiny-voca",
    "cohere_asr_v2"
  ]
}

const OUT = join(import.meta.dir, "../assets/backends/llama.cpp-architectures.json")

/** The one llama.cpp release every platform pins. */
export const pinnedTag = (): string => {
  const tags = new Set([
    ...manifest.targets.flatMap((t) => t.runtimes["llama-server"]?.tag ?? []),
    windows["llama-server"].tag,
    windows["llama-server-cuda"].tag
  ])
  if (tags.size !== 1) throw new Error(`llama.cpp pins differ between platforms: ${[...tags].join(", ")}`)
  return [...tags][0]!
}

/**
 * The model types llama-server can run for our tasks, sorted: named in llama-arch.cpp, and built by the
 * loader in llama-model.cpp, which doesn't cover every name.
 */
export const runnable = (source: string, loader: string): string[] => {
  const table = /LLM_ARCH_NAMES = \{([\s\S]*?)\n\};/.exec(source)?.[1] ?? ""
  const names = new Map([...table.matchAll(/\{\s*(LLM_ARCH_\w+),\s*"([^"]+)"\s*\}/g)].map((m) => [m[1]!, m[2]!]))
  names.delete("LLM_ARCH_UNKNOWN")
  const diffusion = /bool llm_arch_is_diffusion\([\s\S]*?return true;/.exec(source)?.[0] ?? ""
  const excluded = [...diffusion.matchAll(/case (LLM_ARCH_\w+):/g)].map((m) => names.get(m[1]!)!)
  const mapping = /llama_model_mapping\([\s\S]*?default:/.exec(loader)?.[0] ?? ""
  const loaded = new Set([...mapping.matchAll(/case (LLM_ARCH_\w+):/g)].map((m) => names.get(m[1]!)!))
  if (names.size === 0 || excluded.length === 0 || loaded.size === 0) {
    throw new Error("llama.cpp's source no longer has the expected layout.")
  }
  const known = new Set(names.values())
  for (const name of Object.values(EXCLUDED).flat()) {
    if (!known.has(name)) throw new Error(`llama.cpp no longer has the excluded type ${name}.`)
    excluded.push(name)
  }
  return [...known].filter((name) => loaded.has(name) && !excluded.includes(name)).sort()
}

if (import.meta.main) {
  const tag = pinnedTag()
  const source = async (file: string) => {
    const url = `https://raw.githubusercontent.com/ggml-org/llama.cpp/${tag}/src/${file}`
    const response = await fetch(url)
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
    return response.text()
  }
  const architectures = runnable(...(await Promise.all([source("llama-arch.cpp"), source("llama-model.cpp")])))
  const before: { architectures: string[] } = (await Bun.file(OUT).exists())
    ? await Bun.file(OUT).json()
    : { architectures: [] }
  await Bun.write(OUT, JSON.stringify({ tag, architectures }, null, 2) + "\n")
  const added = architectures.filter((a) => !before.architectures.includes(a))
  const removed = before.architectures.filter((a) => !architectures.includes(a))
  console.log(`${tag}: ${architectures.length} model types. Removed: ${removed.join(", ") || "none"}.`)
  console.log(`Added: ${added.join(", ") || "none"}. Exclude any that are drafts, speech or not models.`)
}
