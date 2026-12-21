// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The configure settings a `--config` TOML file may carry (internal/conf/overrides.go).
 */
import { Result } from "effect"
import { parseHeaders, validateEndpoint } from "../obs/otlpconfig.ts"
import { KINDS, type MemoryReserve } from "../store/config.ts"
import { parse as parseToml, sortedKeys, TomlError } from "../toml/Toml.ts"
import { DocumentError, kindField } from "./conf.ts"

/** The configure settings a TOML file may carry; undefined is a key the file doesn't set. */
export interface Overrides {
  root?: string | undefined
  host?: string | undefined
  sttHost?: string | undefined
  ctxMode?: string | undefined
  otelEndpoint?: string | undefined
  otelHeaders?: string | undefined
  hfToken?: string | undefined
  parallel?: string | undefined
  port?: number | undefined
  sttPort?: number | undefined
  ctxSize?: number | undefined
  otelSampleRatio?: number | undefined
  selected: Record<string, Array<string>>
  active: Record<string, string | undefined>
  systemReserve?: MemoryReserve | undefined
  acceleratorReserve?: MemoryReserve | undefined
}

export const emptyOverrides = (): Overrides => ({ selected: {}, active: {} })

const isTable = (x: unknown): x is Readonly<Record<string, unknown>> =>
  typeof x === "object" && x !== null && !Array.isArray(x)

/**
 * Reads a configure TOML document: known keys only, checked by type and range. A document that isn't
 * valid is a DocumentError, whose message names the problem.
 */
export const parseOverrides = (text: string): Result.Result<Overrides, DocumentError> => {
  const doc = parseToml(text)
  if (doc instanceof TomlError) {
    return Result.fail(new DocumentError({ message: `Invalid TOML configuration: ${doc.message}` }))
  }
  const o = emptyOverrides()
  const issues: Array<string> = []
  const bad = (key: string, msg: string) => issues.push(`${key}: ${msg}`)
  const str = (key: string, v: unknown): string | undefined => {
    if (typeof v !== "string") {
      bad(key, "Invalid input: expected string")
      return undefined
    }
    return v
  }
  const num = (key: string, v: unknown, lo: number, hi: number): number | undefined => {
    if (typeof v !== "bigint" || v < BigInt(lo) || v > BigInt(hi)) {
      bad(key, `must be an integer from ${lo} to ${hi}`)
      return undefined
    }
    return Number(v)
  }
  for (const k of sortedKeys(doc)) {
    const v: unknown = doc[k]
    switch (k) {
      case "root":
        o.root = str(k, v)
        break
      case "host":
        o.host = str(k, v)
        break
      case "sttHost":
        o.sttHost = str(k, v)
        break
      case "hfToken":
        o.hfToken = str(k, v)
        break
      case "otelEndpoint":
        o.otelEndpoint = str(k, v)
        if (o.otelEndpoint !== undefined && o.otelEndpoint !== "") {
          const msg = validateEndpoint(o.otelEndpoint)
          if (msg !== "") bad(k, msg)
        }
        break
      case "otelHeaders":
        o.otelHeaders = str(k, v)
        if (o.otelHeaders !== undefined) {
          const h = parseHeaders(o.otelHeaders)
          if (Result.isFailure(h)) bad(k, h.failure.message)
        }
        break
      case "ctxMode":
        o.ctxMode = str(k, v)
        if (o.ctxMode !== undefined && o.ctxMode !== "auto" && o.ctxMode !== "explicit") {
          bad(k, `Invalid option: expected one of "auto"|"explicit"`)
        }
        break
      case "parallel":
        if (typeof v === "string") {
          if (v !== "auto") bad(k, `must be "auto" or 1-4`)
          o.parallel = v
        } else if (typeof v === "bigint") {
          if (v < 1n || v > 4n) bad(k, `must be "auto" or 1-4`)
          o.parallel = v.toString()
        } else {
          bad(k, `must be "auto" or 1-4`)
        }
        break
      case "port":
        o.port = num(k, v, 1, 65535)
        break
      case "sttPort":
        o.sttPort = num(k, v, 1, 65535)
        break
      case "ctxSize":
        o.ctxSize = num(k, v, 1, 2_147_483_647)
        break
      case "otelSampleRatio":
        o.otelSampleRatio = num(k, v, 0, 100)
        break
      case "memory": {
        if (!isTable(v)) {
          bad(k, "Invalid input: expected object")
          break
        }
        for (const rk of sortedKeys(v)) {
          const r = v[rk]
          if (!isTable(r) || (rk !== "systemReserve" && rk !== "acceleratorReserve")) {
            bad(`memory.${rk}`, "Unrecognized key")
            continue
          }
          const res: MemoryReserve =
            rk === "acceleratorReserve" ? { percent: 10, minimumGb: 2 } : { percent: 15, minimumGb: 8 }
          // Go ranges over a map here, in no set order; sorted keys make the issues' order stable.
          for (const fk of sortedKeys(r)) {
            const fv = r[fk]
            const f = typeof fv === "bigint" ? Number(fv) : typeof fv === "number" ? fv : undefined
            if (f === undefined) bad(`memory.${rk}.${fk}`, "Invalid input: expected number")
            else if (fk === "percent" && f >= 0 && f <= 100) res.percent = f
            else if (fk === "minimumGb" && f >= 0) res.minimumGb = f
            else bad(`memory.${rk}.${fk}`, "Invalid value")
          }
          if (rk === "systemReserve") o.systemReserve = res
          else o.acceleratorReserve = res
        }
        break
      }
      default: {
        let kind = ""
        for (const kk of KINDS) {
          if (k === `selected${kindField(kk)}Models` || k === `active${kindField(kk)}Model`) kind = kk
        }
        if (kind !== "" && k.startsWith("selected")) {
          if (!Array.isArray(v)) {
            bad(k, "Invalid input: expected array")
            continue
          }
          o.selected[kind] = v.map((e: unknown) => {
            if (typeof e === "string") return e
            bad(k, "Invalid input: expected string")
            return ""
          })
        } else if (kind !== "") {
          o.active[kind] = str(k, v)
        } else {
          bad(k, "Unrecognized key")
        }
      }
    }
  }
  if (issues.length > 0) return Result.fail(new DocumentError({ message: issues.join("; ") }))
  return Result.succeed(o)
}
