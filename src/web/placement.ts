// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Placement card on a model's page: where the model runs (GPU, CPU
 * or split), what auto did and why, and the advanced modes. Copy is about capacity and CPU use only.
 */
import { Effect } from "effect"
import * as Auth from "../auth/auth.ts"
import { apiErrorMessage } from "./api.ts"
import type { UI } from "./core.ts"
import { type Req, type Res } from "./http.ts"
import { encodeJSON, field, num, parseInteger, parseJSON, record, str } from "./json.ts"
import { isObject } from "../shared/guards.ts"

/** One split, and its details in words. */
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

const gb = (b: number) => `${(b / 2 ** 30).toFixed(1)} GB`

/** Details, in words, of one split. */
const splitLines = (p: Omit<PlacementSplit, "Lines">): Array<string> => {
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
  if (!isObject(v)) return undefined
  const s = (k: string) => str(v[k])
  const i = (k: string) => Math.trunc(num(v[k]))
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

export const placementData = Effect.fn("web.placementData")(function* (
  u: UI,
  r: Req,
  id: string,
  notice: string,
  failure: string
) {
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
  const res = yield* u.call(r, "GET", "/_localbase/models/" + encodeURIComponent(id) + "/placement", "", undefined)
  if (res.status !== 200) {
    if (v.Error === "") v.Error = apiErrorMessage(res)
    // No placement planning on this gateway.
    return v.Error === "" ? undefined : v
  }
  const st = parseJSON(res.body)
  if (!isObject(st)) return undefined
  v.Requested = record(st.requested)
  v.Loaded = st.loaded === true
  v.Resolved = splitOf(field(st, "resolved"))
  v.Next = splitOf(field(st, "next"))
  v.PendingNextLoad = st.pendingNextLoad === true
  if (isObject(st.nextError)) v.NextError = str(st.nextError.message)
  return v
})

/** placementPost saves the card's form through the API. */
export const placementPost = Effect.fn("web.placementPost")(function* (u: UI, r: Req, w: Res) {
  const id = r.pathValue("id")
  const fragment = (notice: string, failure: string) =>
    Effect.gen(function* () {
      yield* u.render(
        r,
        w,
        "details",
        { Placement: yield* placementData(u, r, id, notice, failure) },
        "placement-card-frag"
      )
    })
  let method = "PUT"
  const body: Record<string, unknown> = {}
  if (r.postFormValue("action") === "reset") method = "DELETE"
  else {
    const mode = r.postFormValue("mode")
    if (mode === "custom") {
      for (const [property, key] of [
        ["cpuMoeLayers", "cpu_moe_layers"],
        ["gpuLayers", "gpu_layers"]
      ] as const) {
        const v = r.postFormValue(key)
        if (v === "") continue
        const n = parseInteger(v)
        if (n === undefined) return yield* fragment("", "Layer counts are whole numbers.")
        body[property] = n
      }
    }
    const ctx = r.postFormValue("context_size")
    if (ctx !== "" && ctx !== r.postFormValue("context_size_was")) {
      const n = parseInteger(ctx)
      if (n === undefined) return yield* fragment("", "The context size is a whole number of tokens.")
      body.contextSize = n
    }
    body.mode = mode
  }
  let b: Uint8Array | undefined
  if (method === "PUT") {
    b = encodeJSON(body)
  }
  const res = yield* u.call(
    r,
    method,
    "/_localbase/models/" + encodeURIComponent(id) + "/placement",
    "application/json",
    b
  )
  const msg = apiErrorMessage(res)
  if (msg !== "" || res.status !== 200) {
    return yield* fragment("", msg !== "" ? msg : "Could not save the placement.")
  }
  yield* fragment("Saved. It applies the next time the model loads.", "")
})
