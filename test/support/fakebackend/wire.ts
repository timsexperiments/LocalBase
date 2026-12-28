// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Responses, stderr, logs and crashes. */
import { appendFileSync, writeSync } from "node:fs"

export type Handler = (request: Request) => Response | Promise<Response>

/** One stderr line, written before the next statement can exit. */
export const say = (line: string | Uint8Array) => {
  writeSync(2, typeof line === "string" ? Buffer.from(`${line}\n`) : line)
}

/** JSON with sorted keys and a final newline. */
export const stringify = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v
  ) + "\n"

export const text = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } })

export const json = (value: unknown, status = 200) =>
  new Response(stringify(value), { status, headers: { "content-type": "application/json" } })

/** An error as llama-server writes it: no final newline. */
export const errorJson = (error: object, status: number) =>
  new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } })

/** The request's JSON object; empty when the body is anything else. */
export const body = async (request: Request): Promise<Record<string, unknown>> => {
  const value: unknown = await request.json().catch(() => undefined)
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {}
}

export const str = (value: unknown): string => (typeof value === "string" ? value : "")

/** The request's form; empty when the body is not one. */
export const form = async (request: Request) => {
  const data = await request.formData().catch(() => new FormData())
  return (field: string) => str(data.get(field))
}

export const appendLine = (variable: string, line: string) => {
  const path = process.env[variable]
  if (path) appendFileSync(path, line, { mode: 0o600 })
}

export const noteCancelled = () => appendLine("GGML_FAKE_CANCEL_LOG", "cancelled\n")

/** An answer that stops after its first bytes, the process with it. */
const dieHalfway = () =>
  new Response(
    new ReadableStream({
      type: "direct",
      pull: async (controller) => {
        controller.write('{"partial":')
        await controller.flush()
        setTimeout(() => process.exit(9), 20)
        await new Promise(() => {})
      }
    }),
    // The audio headers are what a speech answer starts with.
    { headers: { "content-type": "application/json", "x-audio-format": "s16le", "x-sample-rate": "24000" } }
  )

/** The crash `asked` requests: nothing back, a truncated answer to return, or undefined for none. */
export const crash = (asked: string): Response | undefined => {
  if (asked.includes("fake:die-body")) return dieHalfway()
  if (asked.includes("fake:die-saying")) {
    say("fake: ran out of device memory at layer 7")
    process.exit(1)
  }
  if (asked.includes("fake:die")) process.exit(9)
  return undefined
}

/**
 * llama-server's 400 for an input over its physical batch size: "fake:batch" with the numbers,
 * "fake:batch-plain" without.
 */
export const batchOverflow = (asked: string): Response | undefined => {
  const limit = "increase the physical batch size"
  const message =
    asked === "fake:batch"
      ? `input (27634 tokens) is too large to process. ${limit} (current batch size: 8192)`
      : asked === "fake:batch-plain"
        ? `input is too large to process. ${limit}`
        : undefined
  return message === undefined ? undefined : errorJson({ code: 400, message, type: "invalid_request_error" }, 400)
}
