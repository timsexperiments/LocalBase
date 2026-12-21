// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Backend ports (internal/runtime/ports.go, backend_ports.go). */
import { Effect } from "effect"
import { connect } from "node:net"
import type { Config } from "../store/config.ts"
import { atoi } from "./files.ts"

/**
 * The speech, image and video backends' ports with no flag and no base. upgrade's survivor check
 * reads them too.
 */
export const MEDIA_DEFAULT_PORTS: Readonly<Record<string, number>> = { tts: 8092, image: 8090, video: 8091 }

/** The order of --runtime-port-base's block. */
export const PORT_ORDER: ReadonlyArray<string> = ["llm", "stt", "tts", "image", "video"]

/** A runtime's port in the block from base, or configured with no base. */
export const portInBlock = (base: number, kind: string, configured: number): number =>
  base <= 0 ? configured : base + PORT_ORDER.indexOf(kind)

/**
 * Where this root's backends listen, as configured, with serve's flags as given (`--x value` or
 * `--x=value`). Only a kind this root uses counts.
 */
export const backendPorts = (cfg: Config, args: ReadonlyArray<string>): Array<number> => {
  const flag = (name: string): number | undefined => {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!
      if (a.startsWith(`--${name}=`)) return atoi(a.slice(name.length + 3))
      if (a === `--${name}` && i + 1 < args.length) return atoi(args[i + 1]!)
    }
    return undefined
  }
  const base = flag("runtime-port-base") ?? 0
  const defaults: Record<string, number> = { llm: cfg.port, stt: cfg.sttPort, ...MEDIA_DEFAULT_PORTS }
  const out: Array<number> = []
  for (const kind of PORT_ORDER) {
    const p = flag(`${kind}-port`) ?? portInBlock(base, kind, defaults[kind] ?? 0)
    if (p > 0 && ((cfg.selected[kind] ?? []).length > 0 || (cfg.active[kind] ?? "") !== "")) out.push(p)
  }
  return out
}

/** Whether something accepts a TCP connection at host:port within timeoutMs. */
export const dials = (host: string, port: number, timeoutMs: number): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    const s = connect({ host, port })
    const done = (ok: boolean) => {
      clearTimeout(timer)
      s.destroy()
      resume(Effect.succeed(ok))
    }
    const timer = setTimeout(() => done(false), timeoutMs)
    s.once("connect", () => done(true))
    s.once("error", () => done(false))
    return Effect.sync(() => {
      clearTimeout(timer)
      s.destroy()
    })
  })

/** Whether something accepts a connection on the loopback port. */
export const portListening = (port: number): Effect.Effect<boolean> => dials("127.0.0.1", port, 500)
