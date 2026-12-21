// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Placement card on a model's page (placement.go, DESIGN §20.2): where the model runs (GPU, CPU
 * or split), what auto did and why, and the advanced modes. Copy is about capacity and CPU use only.
 */
import { Effect } from "effect"
import * as Auth from "../auth/auth.ts"
import { type UI, apiError, goJSON, parseJSON } from "./core.ts"
import { type Req, type Res, pathEscape } from "./http.ts"
import { goParseInt } from "./labimage.ts"
import { goField } from "./lab.ts"
import { sprintf } from "./template/values.ts"

/** One split, with Go's field names, and its details in words. */
export interface PlacementSplit {
  readonly Mode: string
  readonly Platform: string
  readonly GPULayers: number
  readonly TotalLayers: number
  readonly CPUMoELayers: number
  readonly HostTensors: number
  readonly HostBytes: number
  readonly FreeVRAMBytes: number
  readonly ReserveBytes: number
  readonly Note: string
  readonly PlannedAt: string
  readonly ContextSize: number
  readonly Lines: () => ReadonlyArray<string>
}

const gb = (b: number) => sprintf("%.1f", [b / 2 ** 30]) + " GB"

/** Details, in words, of one split. */
export const splitLines = (p: Omit<PlacementSplit, "Lines">): Array<string> => {
  const lines = [`${p.GPULayers} of ${p.TotalLayers} layers on the GPU`]
  if (p.CPUMoELayers > 0) {
    lines.push(`Expert weights of layers 0–${p.CPUMoELayers - 1} (${p.HostTensors} tensors) in system memory`)
  }
  if (p.HostBytes > 0) lines.push(gb(p.HostBytes) + " of system memory used by the model")
  if (p.Platform === "discrete-nvidia" && p.PlannedAt !== "") {
    lines.push(
      "Planned at " +
        p.PlannedAt +
        " against " +
        gb(p.FreeVRAMBytes) +
        " of free GPU memory (" +
        gb(p.ReserveBytes) +
        " kept free)"
    )
  }
  return lines
}

const splitOf = (v: unknown): PlacementSplit | undefined => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined
  const s = (k: string) => {
    const x = goField(v, k)
    return typeof x === "string" ? x : ""
  }
  const i = (k: string) => {
    const x = goField(v, k)
    return typeof x === "number" ? Math.trunc(x) : 0
  }
  const p = {
    Mode: s("mode"),
    Platform: s("platform"),
    GPULayers: i("gpuLayers"),
    TotalLayers: i("totalLayers"),
    CPUMoELayers: i("cpuMoeLayers"),
    HostTensors: i("hostTensors"),
    HostBytes: i("hostBytes"),
    FreeVRAMBytes: i("freeVramBytes"),
    ReserveBytes: i("reserveBytes"),
    Note: s("note"),
    PlannedAt: s("plannedAt"),
    ContextSize: i("contextSize")
  }
  return { ...p, Lines: () => splitLines(p) }
}

export interface PlacementView {
  readonly ID: string
  /** Never undefined: Go indexes its nil map to nothing, and the template port refuses an untyped nil. */
  Requested: Record<string, unknown>
  Loaded: boolean
  Resolved: PlacementSplit | undefined
  Next: PlacementSplit | undefined
  NextError: string
  PendingNextLoad: boolean
  readonly CanManage: boolean
  readonly Notice: string
  Error: string
  /** A stored number for a form field ("" when unset; 0 stays 0). */
  readonly ReqInt: (name: string) => string
}

export const placementData = (u: UI, r: Req, id: string, notice: string, failure: string) =>
  Effect.gen(function* () {
    const v: PlacementView = {
      ID: id,
      CanManage: Auth.can(u.caller(r), "models:manage"),
      Notice: notice,
      Error: failure,
      Requested: {},
      Loaded: false,
      Resolved: undefined,
      Next: undefined,
      NextError: "",
      PendingNextLoad: false,
      ReqInt: (name) => {
        const n = v.Requested[name]
        return typeof n === "number" ? String(Math.trunc(n)) : ""
      }
    }
    const res = yield* u.call(r, "GET", "/_localbase/models/" + pathEscape(id) + "/placement", "", undefined)
    if (res.status !== 200) {
      if (v.Error === "") v.Error = apiError(res)
      // No placement planning on this gateway.
      return v.Error === "" ? undefined : v
    }
    const p = parseJSON(res.body)
    if (!p.ok || typeof p.value !== "object" || p.value === null || Array.isArray(p.value)) return undefined
    const st = p.value
    const req = goField(st, "requested")
    v.Requested = typeof req === "object" && req !== null && !Array.isArray(req) ? (req as Record<string, unknown>) : {}
    v.Loaded = goField(st, "loaded") === true
    v.Resolved = splitOf(goField(st, "resolved"))
    v.Next = splitOf(goField(st, "next"))
    v.PendingNextLoad = goField(st, "pendingNextLoad") === true
    const ne = goField(st, "nextError")
    if (typeof ne === "object" && ne !== null) {
      const m = goField(ne, "message")
      v.NextError = typeof m === "string" ? m : ""
    }
    return v
  })

/** placementPost saves the card's form through the API. */
export const placementPost = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const id = r.pathValue("id")
    const fragment = (notice: string, failure: string) =>
      Effect.gen(function* () {
        r.headers.set("HX-Request", "true")
        r.headers.set("HX-Target", "placement-card-frag")
        yield* u.render(r, w, "details", { Placement: yield* placementData(u, r, id, notice, failure) })
      })
    let method = "PUT"
    const body: Record<string, unknown> = {}
    if (r.postFormValue("action") === "reset") method = "DELETE"
    else {
      const mode = r.postFormValue("mode")
      if (mode === "custom") {
        for (const [field, key] of [
          ["cpuMoeLayers", "cpu_moe_layers"],
          ["gpuLayers", "gpu_layers"]
        ] as const) {
          const v = r.postFormValue(key)
          if (v === "") continue
          const n = goParseInt(v, 64)
          if (n === undefined) return yield* fragment("", "Layer counts are whole numbers.")
          body[field] = n
        }
      }
      const ctx = r.postFormValue("context_size")
      if (ctx !== "" && ctx !== r.postFormValue("context_size_was")) {
        const n = goParseInt(ctx, 64)
        if (n === undefined) return yield* fragment("", "The context size is a whole number of tokens.")
        body.contextSize = n
      }
      body.mode = mode
    }
    let b: Uint8Array | undefined
    if (method === "PUT") {
      const sorted: Record<string, unknown> = {}
      for (const k of Object.keys(body).sort()) sorted[k] = body[k]
      b = new TextEncoder().encode(goJSON(sorted))
    }
    const res = yield* u.call(r, method, "/_localbase/models/" + pathEscape(id) + "/placement", "application/json", b)
    const msg = apiError(res)
    if (msg !== "" || res.status !== 200) {
      return yield* fragment("", msg !== "" ? msg : "Could not save the placement.")
    }
    yield* fragment("Saved. It applies the next time the model loads.", "")
  })
