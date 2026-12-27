// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Runs on a test gateway's fake backend: starting them, following them, and waiting for how they end. */
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import type { Manager } from "../../../src/gateway/runs/manager.ts"
import { tempDir } from "../../fixture.ts"
import { answer, chatBody, type Gateway, newGateway, type Options, type Sent, waitFor } from "../gatewaytest.ts"

export const RUNS = "/_localbase/runs"
export const CHAT_RUN = `${RUNS}/v1/chat/completions`

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RunJson = any

export interface RunEvent {
  readonly id: number
  readonly name: string
  readonly data: string
}

/** What the fake backend streams for "fake:slow n" and "fake:burst n". */
export const wordsOf = (n: number): string => Array.from({ length: n }, (_, i) => `w${i + 1} `).join("")

export const content = (run: RunJson): string => run.output?.content ?? ""

const chunks = (events: ReadonlyArray<RunEvent>) => events.filter((e) => e.name === "chunk")

/** Until this many words have come. */
export const words = (n: number) => (events: ReadonlyArray<RunEvent>) => chunks(events).length >= n

export const textOf = (events: ReadonlyArray<RunEvent>): string =>
  chunks(events)
    .map((e) => JSON.parse(e.data).choices[0]?.delta.content ?? "")
    .join("")

export interface Follow {
  readonly query?: string
  readonly headers?: Record<string, string>
  /** Leaves once this is so; otherwise the stream is read to its end. */
  readonly until?: (events: ReadonlyArray<RunEvent>) => boolean
}

/** One caller's runs on a gateway; token is their key. */
export const runsOf = (g: Gateway, token?: string) => {
  const as: Pick<Sent, "token"> = token === undefined ? {} : { token }
  const send = (method: string, path = "", o: Sent = {}) => g.send(method, RUNS + path, { ...as, ...o })
  const get = async (id: string): Promise<RunJson> => (await send("GET", `/${id}`)).json
  const create = (target: string, body: Sent["body"]) => send("POST", target, { body })
  return {
    send,
    get,
    create,
    /** Starts a chat and returns its id. */
    start: async (text: string): Promise<string> => {
      const r = await create("/v1/chat/completions", chatBody(text))
      if (r.status !== 202) throw new Error(`create: ${r.status} ${r.body}`)
      return r.json.id
    },
    list: async (): Promise<Array<RunJson>> => (await send("GET")).json.data,
    /** The run once it has this status. It fails if the run ends any other way. */
    ended: async (id: string, status: string): Promise<RunJson> => {
      let run: RunJson
      const settled = async () => {
        run = await get(id)
        return run.status === status || run.endedAt !== null
      }
      if (!(await waitFor(10_000, settled)) || run.status !== status)
        throw new Error(`run ${id} is ${JSON.stringify(run)}, want ${status}`)
      return run
    },
    events: async (id: string, { query = "", headers = {}, until = () => false }: Follow = {}) => {
      const leave = new AbortController()
      const signal = AbortSignal.any([leave.signal, AbortSignal.timeout(15_000)])
      const res = await g.fetch(`${RUNS}/${id}/events${query}`, { ...as, headers, signal })
      if (res.status !== 200) throw new Error(`events: ${JSON.stringify(await answer(res))}`)
      const events: Array<RunEvent> = []
      let comments = 0
      let rest = ""
      for await (const text of res.body!.pipeThrough(new TextDecoderStream())) {
        const blocks = (rest + text).split("\n\n")
        rest = blocks.pop() ?? ""
        for (const block of blocks) {
          const field = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(block)?.[1] ?? ""
          if (block.startsWith(":")) comments++
          if (field("event") === "") continue
          events.push({ id: Number(field("id")), name: field("event"), data: field("data") })
          if (until(events)) {
            leave.abort()
            return { events, comments, headers: res.headers }
          }
        }
      }
      return { events, comments, headers: res.headers }
    }
  }
}

/** A no-auth gateway that keeps its runs in dir, its caller's runs, and their manager. */
export const runGateway = async (o: Options = {}, dir = join(tempDir("lb-runs-"), "runs")) => {
  mkdirSync(join(dir, ".."), { recursive: true })
  const g = await newGateway({ fake: true, noAuth: true, runsDir: dir, ...o })
  const mgr: Manager = g.server.runs
  return { g, mgr, dir, runs: runsOf(g), flushed: () => Effect.runPromise(mgr.checkpoints.flush) }
}
