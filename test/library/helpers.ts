// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A library on a new root, and sources its imports download from. */
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { importedDir, resolve } from "../../src/acquire/acquire.ts"
import type { Hooks, Job } from "../../src/library/jobs.ts"
import { type Library, open as openLibrary } from "../../src/library/library.ts"
import { artifact, model, ROLE_WEIGHTS, type Source, source, variant } from "../../src/models/model.ts"
import { init, open as openRoot } from "../../src/root/root.ts"
import { open as openStore } from "../../src/store/handle.ts"
import { ggufBytes } from "../acquire/helpers.ts"
import { writeGGUF } from "../gguf/builder.ts"
import { loadWithFormer } from "../catalog/former.ts"
import * as effects from "../effects.ts"
import { afterTest, tempDir } from "../tempDirs.ts"
import { planOptions } from "./fixtures/planOptions.ts"

export { run } from "../effects.ts"
export { afterTest as cleanup, tempDir } from "../tempDirs.ts"

const { run, sleep, serveLocal, waitFor } = effects

/** Sets one environment variable until the test ends. */
export const setEnv = (name: string, value: string) => effects.setEnv({ [name]: value })

export const serve = (fetch: (request: Request) => Response | Promise<Response>): string => serveLocal(fetch).url

/** A library over a new root, its catalog with the withdrawn models. Its imports stop when the test ends. */
export const newTestLibrary = async (): Promise<Library> => {
  const dir = tempDir()
  setEnv("XDG_RUNTIME_DIR", dir)
  const root = await run(init(join(dir, "root")).pipe(Effect.flatMap((made) => openRoot(made.dir))))
  const store = await run(openStore(root.db))
  const library = await run(openLibrary(root, store, await run(loadWithFormer()), []))
  afterTest(async () => {
    await run(library.stopImports(5000))
    await run(Effect.ignore(store.close))
  })
  return library
}

export const onlyVariant = [variant({ id: "q4", artifacts: [artifact({ filename: "w.gguf", required: true })] })]

/** Puts the import's file where a finished import has it. */
export const placeImport = (l: Library, id: string, name = "w.gguf") => {
  fs.mkdirSync(importedDir(l.root.dir, id), { recursive: true })
  fs.writeFileSync(join(importedDir(l.root.dir, id), name), "GGUF")
}

/** Adds an import of one file from `from`, with the file here or missing. */
export const addImport = async (l: Library, id: string, task: string, from: Partial<Source>, here: boolean) => {
  const file = artifact({ filename: "w.gguf", required: true, source: source(from) })
  const variants = [variant({ id: "q4", artifacts: [file] })]
  await run(l.addDefinition(model({ id, name: `My ${id}`, tasks: [task], variants })))
  if (here) placeImport(l, id)
}

/** Adds an import to chat with whose file has this chat template, or none. */
export const addWithTemplate = async (l: Library, id: string, template?: string) => {
  const weights = artifact({ filename: "w.gguf", required: true, role: ROLE_WEIGHTS, sha256: "a".repeat(64) })
  const variants = [variant({ id: "q4", artifacts: [weights] })]
  await run(l.addDefinition(model({ id, name: `My ${id}`, tasks: ["chat"], variants })))
  placeImport(l, id)
  const more = template === undefined ? {} : { "tokenizer.chat_template": template }
  writeGGUF(join(importedDir(l.root.dir, id), "w.gguf"), {
    "general.architecture": "llama",
    "llama.context_length": 100_000,
    ...more
  })
}
/** Three to compare: one that has tools, one that doesn't, and one that doesn't say. */
export const addEachKind = async (l: Library) => {
  await addWithTemplate(
    l,
    "able",
    "{% for tool in tools %}{{ tool }}{% endfor %}{% if enable_thinking %}<think>{% endif %}"
  )
  await addWithTemplate(l, "plain", "{{ messages[0]['content'] }}")
  await addWithTemplate(l, "unsaid")
}

const CHUNK = new Uint8Array(16 << 10)
const MAX_CHUNKS = 4096

/** Sends without a length until the client goes away: 64 MiB at most, then nothing for 30 s. */
export const slowSource = (): string =>
  serve((request) => {
    if (request.headers.get("range") === "bytes=0-0") {
      const probe = new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(CHUNK), c.close()) })
      return new Response(probe)
    }
    const gone = () => request.signal.aborted
    const pull = async (c: ReadableStreamDefaultController<Uint8Array>) => {
      for (let sent = 0; sent < MAX_CHUNKS && !gone(); sent++, await sleep(5)) c.enqueue(CHUNK)
      for (let i = 0; i < 3000 && !gone(); i++) await sleep(10)
      c.close()
    }
    return new Response(new ReadableStream({ pull }))
  })

/** A model file whose second half waits for `rest`. */
export const fileSource = (rest: Promise<void> = Promise.resolve()): string => {
  const file = ggufBytes("qwen3", 4096)
  const half = file.length / 2
  return serve((request) => {
    const headers = { "Content-Length": `${file.length}` }
    if (request.method === "HEAD") return new Response(null, { headers })
    if (request.headers.get("range") === "bytes=0-0") {
      const range = { "Content-Range": `bytes 0-0/${file.length}` }
      return new Response(file.slice(0, 1), { status: 206, headers: range })
    }
    const start = async (c: ReadableStreamDefaultController<Uint8Array>) => {
      c.enqueue(file.slice(0, half))
      await rest
      c.enqueue(file.slice(half))
      c.close()
    }
    return new Response(new ReadableStream({ start }), { headers })
  })
}

export const planFor = (rootDir: string, source: string, id: string) => resolve(rootDir, planOptions(source, id))

/** Starts importing `id` from source. */
export const startImport = async (l: Library, source: string, id: string) => {
  const job = await run(l.startImport(await run(planFor(l.root.dir, source, id)), ""))
  const until = async (what: string, met: (job: Job) => boolean): Promise<Job> => {
    await waitFor(`${id} to be ${what}`, () => met(l.job(job)!))
    return l.job(job)!
  }
  return {
    ...{ id, job },
    now: () => l.job(job)!,
    cancel: () => l.cancelImport(job),
    downloading: () => until("downloading", (j) => j.state === "running" && j.progress.done > 0),
    ended: () => until("over", (j) => j.state !== "running")
  }
}

/** A new library importing `id` from source. */
export const importing = async (source: string, id: string, hooks: Hooks = {}) => {
  const l = await newTestLibrary()
  l.jobs.hooks = hooks
  return { l, ...(await startImport(l, source, id)) }
}

/** Whether the library lists the import, and how many files it has in place. */
export const published = async (l: Library, id: string) => {
  const dir = importedDir(l.root.dir, id)
  return {
    listed: (await run(l.store.importedModelById(id))) !== undefined,
    files: fs.existsSync(dir) ? fs.readdirSync(dir).length : 0
  }
}

export const stagingDir = (l: Library) => join(l.root.dir, "models", ".staging")

/** How many downloads are staged; the validator beside a partial one is not counted. */
export const stagedFiles = (l: Library): number =>
  fs.existsSync(stagingDir(l))
    ? fs
        .readdirSync(stagingDir(l), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && !entry.name.endsWith(".validator")).length
    : 0
