// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The real `local-base serve` in a process of its own, on a prepared root, over the fake llama-server. */
import { Database } from "bun:sqlite"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type cleanupStack, ensureFakeBackend, makeRoot, MODEL, newKey, ports, type RootOptions } from "../fixture.ts"

const MAIN = join(import.meta.dir, "../../src/main.ts")
const GIB = 2 ** 30

export interface Options extends RootOptions {
  readonly args?: ReadonlyArray<string>
  readonly env?: Record<string, string>
  /** The memory of the host it runs on, in GiB; a roomy one when left out. */
  readonly memory?: { readonly capacity: number; readonly available: number }
}

const serve = async (root: string, { args = [], env = {}, memory }: Options) => {
  if (memory !== undefined) {
    const host = join(root, "host.json")
    const capacityBytes = memory.capacity * GIB
    const availableBytes = memory.available * GIB
    const facts = {
      capacityBytes,
      unified: true,
      gpuWorkingSetBytes: capacityBytes,
      availableBytes,
      pressure: "normal"
    }
    writeFileSync(host, JSON.stringify(facts))
    env = { ...env, LOCALBASE_LAB_HOST_FILE: host }
  }
  const port = ports()
  const flags = ["--root", root, "--port", String(port.gateway), "--llm-port", String(port.llm)]
  const lab = { LOCALBASE_DEVICE_ID: "fixture-device", LOCALBASE_LLAMA_SERVER: ensureFakeBackend() }
  const proc = Bun.spawn(["bun", MAIN, "serve", ...flags, ...args], {
    env: { ...process.env, ...lab, ...env },
    stdout: "pipe",
    stderr: "pipe"
  })
  let output = ""
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) output += new TextDecoder().decode(chunk)
  }
  const printed = Promise.all([collect(proc.stdout), collect(proc.stderr)])
  const url = `http://127.0.0.1:${port.gateway}`
  /** Waits until it printed this, or ended. */
  const until = async (text: string) => {
    for (const end = Date.now() + 20_000; !output.includes(text);) {
      if (Date.now() > end || proc.exitCode !== null) return
      await Bun.sleep(20)
    }
  }
  await until("LocalBase listening on ")
  return {
    url,
    proc,
    until,
    output: () => output,
    /** The logged events of this name. */
    events: (name: string) =>
      readFileSync(join(root, "logs", "events.jsonl"), "utf8")
        .split("\n")
        .filter((line) => line.includes(`"eventName":"${name}"`))
        .map((line) => JSON.parse(line) as { message: string; attributes: Record<string, unknown> }),
    stop: async () => {
      proc.kill("SIGTERM")
      const code = await proc.exited
      await printed
      return code
    }
  }
}

/** A gateway on a new root, stopped and removed with the test. */
export const startGateway = async (undo: ReturnType<typeof cleanupStack>, options: Options = {}) => {
  const key = newKey()
  const { root, cleanup } = makeRoot({ ...options, keys: [{ raw: key }, ...(options.keys ?? [])] })
  undo.add(cleanup)
  const start = async (more: Options = {}) => {
    const started = await serve(root, { ...options, ...more })
    undo.add(started.stop)
    return started
  }
  const gateway = await start()
  return {
    ...gateway,
    root,
    /** Another gateway on the same root. */
    another: () => start(),
    /** Asks the model for an answer to content, with a key that may. */
    chat: (content: string, more: { body?: object; signal?: AbortSignal; key?: string } = {}) =>
      fetch(`${gateway.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${more.key ?? key}` },
        body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content }], ...more.body }),
        ...(more.signal === undefined ? {} : { signal: more.signal })
      }),
    query: (sql: string) => {
      const db = new Database(join(root, "local-base.db"))
      try {
        return db.query(sql).get() as Record<string, unknown>
      } finally {
        db.close()
      }
    }
  }
}

export type Gateway = Awaited<ReturnType<typeof startGateway>>
