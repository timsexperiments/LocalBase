// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase: models_library_golden_test.go.
import { describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { writeMoEGGUF } from "../placement/placementtest.ts"
import { configuredRoot, roomyHost, runApp, sandbox } from "./harness.ts"

const box = sandbox()

/** Go's json.Marshal of a decoded value: map keys sorted, and <, > and & escaped. */
const goMarshal = (v: unknown): string => {
  const sorted = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(sorted)
    if (typeof x === "object" && x !== null) {
      const o = x as Record<string, unknown> // decoded JSON
      return Object.fromEntries(
        Object.keys(o)
          .sort()
          .map((k) => [k, sorted(o[k])])
      )
    }
    return x
  }
  return JSON.stringify(sorted(v)).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026")
}

const decoded = (line: string): unknown => {
  try {
    return JSON.parse(line) as unknown
  } catch {
    return undefined
  }
}

describe("models_library_golden_test.go", () => {
  // The library commands' answers, from list and recommend to import, delete and add-definition, are Go's
  // golden ones, with this device's backend selection masked.
  test("TestModelsLibraryGolden", async () => {
    const host = roomyHost()
    const tmp = box.path("tmp")
    mkdirSync(tmp, { recursive: true })
    const root = await configuredRoot(join(tmp, "root"), host)
    let b = ""
    const step = async (...args: Array<string>) => {
      const r = await runApp(["--root", root, ...args], host)
      b += "$ " + args.join(" ") + "\nexit " + r.code + "\n" + r.out + "\n"
    }
    const write = (path: string, data: string) => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(path, data, { mode: 0o600 })
    }
    write(join(root, "models", "llm", "zeta-loose.gguf"), "x")
    write(join(root, "models", "llm", "alpha-loose.safetensors"), "x")
    write(join(root, "models", "llm", ".hidden.gguf"), "x")
    write(join(root, "models", "stt", "voice.bin"), "x")
    await step("--json", "models", "list")
    await step("models", "list", "--kind", "llm")
    await step("models", "list", "--kind", "tts")
    for (const args of [
      ["--vram", "8"],
      ["--vram", "64"],
      ["--kind", "stt", "--vram", "8"],
      ["--kind", "tts", "--vram", "8"],
      ["--kind", "image", "--vram", "24"],
      ["--kind", "video", "--vram", "64"]
    ]) {
      await step("--json", "models", "recommend", ...args)
    }
    await step("models", "recommend", "--kind", "stt", "--vram", "4")

    const weights = join(tmp, "golden-weights-q4_k_m.gguf")
    writeMoEGGUF(weights, 1 << 20)
    const imported = await runApp(
      ["--root", root, "models", "import", weights, "--task", "chat", "--id", "golden-import", "--name", "Golden"],
      host
    )
    expect({ code: imported.code, out: imported.code === 0 ? "" : imported.out }).toEqual({ code: 0, out: "" })
    const exported = (await runApp(["--root", root, "models", "export", "golden-import"], host)).out
    const def = JSON.parse(exported.slice(exported.indexOf("{"))) as Record<string, unknown> // the export
    const model = typeof def["model"] === "object" && def["model"] !== null ? def["model"] : def
    await step("models", "delete", "qwen3.5-4b-q4_k_m", "--yes")
    await step("models", "delete", "golden-import")
    await step("models", "delete", "golden-import", "--yes")
    await step("models", "delete", "golden-import", "--yes")

    const file = (name: string, v: unknown) => {
      const p = join(tmp, name)
      write(p, goMarshal(v))
      return p
    }
    await step("models", "add-definition", join(tmp, "missing.json"))
    const notJSON = join(tmp, "not.json")
    write(notJSON, "{not json")
    await step("models", "add-definition", notJSON)
    await step("models", "add-definition", file("bad.json", { ...model, id: "Not An Id" }))
    await step("--json", "models", "add-definition", file("wrapped-data.json", { data: { model } }))
    await step("models", "add-definition", file("bare.json", model))
    await step("models", "delete", "golden-import", "--yes")
    await step("models", "add-definition", file("wrapped.json", { model }))
    await step("models", "delete", "golden-import", "--yes")
    await step("models", "add-definition", file("bare2.json", model))

    // The backend selection is this device's, and the move leaves it alone: it is masked in JSON, and its
    // printed block after "Added …" is left out.
    const lines: Array<string> = []
    let inSelection = false
    for (let line of b.split("\n")) {
      if (line.startsWith(`{"data":{"kind":`)) {
        const v = decoded(line) as
          | {
              data: {
                kind?: string
                vramGb?: number
                models?: Array<{ modelId?: string; minVramGb?: number; memorySource?: string; fitVerdict?: string }>
              }
            }
          | undefined // a recommendation
        if (v !== undefined) {
          const d = v.data
          line =
            "picks " +
            JSON.stringify({
              kind: d.kind ?? "",
              vramGb: d.vramGb ?? 0,
              models: (d.models ?? []).map((m) => ({
                modelId: m.modelId ?? "",
                minVramGb: m.minVramGb ?? 0,
                memorySource: m.memorySource ?? "",
                fitVerdict: m.fitVerdict ?? ""
              }))
            })
        }
      } else if (line.startsWith(`{"data":`)) {
        const v = decoded(line) as { data?: Record<string, unknown> } | undefined // an envelope
        if (v !== undefined) {
          if (v.data !== undefined && "selection" in v.data) v.data["selection"] = "<masked>"
          line = goMarshal(v)
        }
      } else if (line.startsWith("Added ")) {
        lines.push(line, "<selection masked>")
        inSelection = true
        continue
      } else if (inSelection && line === "") {
        inSelection = false
      } else if (inSelection) {
        continue
      }
      lines.push(line)
    }
    const got = lines
      .join("\n")
      .replaceAll(realpathSync(tmp), "<tmp>")
      .replaceAll(tmp, "<tmp>")
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<time>")
    const want = readFileSync(join(import.meta.dir, "testdata", "models_library.golden"), "utf8").split("\n")
    const have = got.split("\n")
    const differ: Array<string> = []
    for (let i = 0; i < Math.max(want.length, have.length); i++) {
      if (have[i] !== want[i]) differ.push(`${i + 1}:\n  want ${want[i]}\n  got  ${have[i]}`)
    }
    expect(differ).toEqual([])
  }, 120_000)
})

test("custom URL previews distinguish confirmation, missing task and planned download", async () => {
  const dir = box.path("mirror")
  const calls: string[] = []
  const mirror = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      calls.push(req.headers.get("range") ?? "")
      return new Response("x", { status: 206, headers: { "content-range": "bytes 0-0/4000" } })
    }
  })
  try {
    const args = [
      "--root",
      dir,
      "--json",
      "--non-interactive",
      "models",
      "import",
      mirror.url.origin + "/demo.gguf",
      "--allow-http",
      "--allow-private",
      "--dry-run"
    ]
    const preview = async (...flags: string[]) => {
      const r = await runApp([...args, ...flags], roomyHost())
      expect(r.code, r.out).toBe(0)
      return JSON.parse(r.stdout).data
    }
    expect((await preview()).status).toBe("confirm_source")
    expect(calls).toEqual([])
    expect((await preview("--yes")).status).toBe("choose_task")
    expect(await preview("--yes", "--task", "chat")).toMatchObject({
      status: "planned",
      plan: { totalBytes: 4000 },
      unchecked: expect.arrayContaining(["inference"])
    })
    expect(calls).toEqual(["bytes=0-0", "bytes=0-0"])
  } finally {
    mirror.stop(true)
  }
})
