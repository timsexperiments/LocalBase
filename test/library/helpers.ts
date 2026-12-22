// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Shared by the library tests: a library on a fresh root, sources that send slowly, runners. */
import { afterAll, afterEach } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { ConfigProvider, Effect, Layer, Logger, References } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { importedDir, type Plan, resolve } from "../../src/acquire/acquire.ts"
import { loadWithFormer } from "../catalog/former.ts"
import type { Job } from "../../src/library/jobs.ts"
import { type Library, open as openLibrary } from "../../src/library/library.ts"
import { init, open as openRoot } from "../../src/root/root.ts"
import { open as openStore } from "../../src/store/handle.ts"
import { artifact, model, type Source, source, variant } from "../../src/models/model.ts"
import { writeGGUF } from "../models/helpers.ts"

const dirs: Array<string> = []
const servers: Array<{ stop: (force?: boolean) => unknown }> = []
const cleanups: Array<() => Promise<void>> = []
const saved = new Map<string, string | undefined>()

afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  for (const s of servers.splice(0)) s.stop(true)
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  saved.clear()
})

afterAll(() => {
  for (const d of dirs.splice(0)) {
    try {
      fs.chmodSync(join(d, "root", "models", ".staging"), 0o700)
    } catch {
      // not there
    }
    fs.rmSync(d, { recursive: true, force: true })
  }
})

// No test may reach a proxy, or the real Hugging Face.
for (const n of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HF_ENDPOINT"])
  delete process.env[n]

/** A fresh directory, as t.TempDir gives. */
export const tempDir = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-library-")))
  dirs.push(d)
  return d
}

/** t.Setenv: set for this test, restored after it. */
export const setEnv = (name: string, value: string) => {
  if (!saved.has(name)) saved.set(name, process.env[name])
  process.env[name] = value
}

/** Runs after this test (t.Cleanup). */
export const cleanup = (f: () => Promise<void>) => cleanups.push(f)

/** A logged line: level, message and annotations. */
export interface Logged {
  readonly level: string
  readonly message: unknown
  readonly annotations: Record<string, unknown>
}

/** Every line logged by effects run with {@link run} since the last {@link clearLogs}. */
export const logs: Array<Logged> = []

const logger = Logger.make(({ message, fiber, logLevel }) => {
  logs.push({ level: logLevel, message, annotations: { ...fiber.getRef(References.CurrentLogAnnotations) } })
})

const currentEnv = (): Record<string, string> =>
  Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined))

/** Runs an effect with the environment as it is now, the platform's services, and the test logger. */
export const run = <A, E>(e: Effect.Effect<A, E, BunServices.BunServices>): Promise<A> =>
  Effect.runPromise(
    e.pipe(
      Effect.provide(
        Layer.mergeAll(
          BunServices.layer,
          Logger.layer([logger]),
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: currentEnv() }))
        )
      )
    )
  )

/** The failure of an effect, or undefined. */
export const failure = async <A, E>(e: Effect.Effect<A, E, BunServices.BunServices>): Promise<E | undefined> => {
  const r = await run(Effect.result(e))
  return r._tag === "Success" ? undefined : r.failure
}

/** A library over a fresh root (catalog with former entries), its imports stopped after the test. */
export const newTestLibrary = async (): Promise<Library> => {
  const dir = tempDir()
  setEnv("XDG_RUNTIME_DIR", dir)
  const r = await run(init(join(dir, "root")))
  return openTestLibrary(r.dir)
}

/** A library over an existing root. */
export const openTestLibrary = async (dir: string): Promise<Library> => {
  const r = await run(openRoot(dir))
  const st = await run(openStore(r.db))
  const cat = await run(loadWithFormer())
  const l = await run(openLibrary(r, st, cat, []))
  cleanup(async () => {
    await run(l.stopImports(5000))
    await run(Effect.ignore(st.close))
  })
  return l
}

/** Adds an import of one empty file from `from`, with the file here or missing. */
export const addImport = async (l: Library, id: string, task: string, from: Partial<Source>, here: boolean) => {
  const variants = [
    variant({ id: "q4", artifacts: [artifact({ filename: "w.gguf", required: true, source: source(from) })] })
  ]
  await run(l.addDefinition(model({ id, name: `My ${id}`, tasks: [task], variants })))
  if (!here) return
  fs.mkdirSync(importedDir(l.root.dir, id), { recursive: true })
  fs.writeFileSync(join(importedDir(l.root.dir, id), "w.gguf"), "x")
}

/** A server on a free loopback port, stopped after the test. */
export const serve = (fetch: (req: Request) => Response | Promise<Response>): string => {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch, idleTimeout: 0 })
  servers.push(s)
  return `http://127.0.0.1:${s.port}`
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Keeps sending until the client goes away (bounded, then holds the download open). */
export const slowSource = (): string =>
  serve((req) => {
    const chunk = new Uint8Array(16 << 10)
    // Streamed: no Content-Length, so the size stays unknown.
    if (req.headers.get("range") === "bytes=0-0")
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(chunk)
            c.close()
          }
        })
      )
    let stopped = false
    req.signal.addEventListener("abort", () => {
      stopped = true
    })
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        for (let sent = 0; sent < 64 << 20 && !stopped; sent += chunk.length) {
          c.enqueue(chunk)
          await sleep(5)
        }
        for (let i = 0; i < 3000 && !stopped; i++) await sleep(10)
        c.close()
      }
    })
    return new Response(body)
  })

/** A small file an import accepts. */
export const modelBytes = (): Uint8Array => {
  const p = join(tempDir(), "m.gguf")
  writeGGUF(p, { "general.architecture": "qwen3", "general.file_type": 15, "qwen3.context_length": 4096 }, 4096)
  return new Uint8Array(fs.readFileSync(p))
}

/** A gate a test opens. */
export class Gate {
  private opened = false
  private waiting: Array<() => void> = []
  open(): void {
    this.opened = true
    for (const w of this.waiting.splice(0)) w()
  }
  wait(): Promise<void> {
    return this.opened ? Promise.resolve() : new Promise((r) => this.waiting.push(r))
  }
}

/**
 * Sends a file, holding back the last of it until the gate opens, so a download can be seen
 * running and then let finish.
 */
export const gatedSource = (gate: Gate): string => {
  const body = modelBytes()
  return serve((req) => {
    const length = { "Content-Length": String(body.length) }
    if (req.method === "HEAD") return new Response(null, { headers: length })
    // Bun sets Content-Length from the body it sends, so the size probe answers as a range instead.
    if (req.headers.get("range") === "bytes=0-0")
      return new Response(body.slice(0, 1), { status: 206, headers: { "Content-Range": `bytes 0-0/${body.length}` } })
    const stream = new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(body.slice(0, body.length / 2))
        await gate.wait()
        c.enqueue(body.slice(body.length / 2))
        c.close()
      }
    })
    return new Response(stream, { headers: length })
  })
}

/** An import plan for source/<id>.gguf. */
export const planFor = (l: Library, source: string, id: string): Promise<Plan> =>
  run(
    resolve(l.root.dir, {
      source: `${source}/${id}.gguf`,
      allowHttp: true,
      allowPrivate: true,
      confirmed: true,
      id,
      task: "chat"
    })
  )

/** Waits up to 10 s for a job to meet cond. */
export const waitJob = async (l: Library, id: string, cond: (j: Job) => boolean): Promise<Job> => {
  const deadline = Date.now() + 10_000
  for (;;) {
    const j = l.job(id)
    if (j !== undefined && cond(j)) return j
    if (Date.now() > deadline) throw new Error(`job ${JSON.stringify(j)}`)
    await sleep(10)
  }
}

export const downloading = (j: Job): boolean => j.state === "running" && j.progress.done > 0
export const ended = (j: Job): boolean => j.state !== "running"

/** Files in staging; a partial's validator goes with it, and isn't a file of the model. */
export const stagedFiles = (l: Library): number => {
  let n = 0
  const walk = (d: string) => {
    let entries: Array<fs.Dirent>
    try {
      entries = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.isDirectory()) walk(join(d, e.name))
      else if (!e.name.endsWith(".validator")) n++
    }
  }
  walk(join(l.root.dir, "models", ".staging"))
  return n
}

export { sleep }
