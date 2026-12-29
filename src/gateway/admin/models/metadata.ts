// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * GET /_localbase/models and /_localbase/models/{id}: catalog facts and observed device state. It never
 * starts runtimes, downloads or hashes files. The paths below a model (placement, admission, unload) are
 * dispatched from here.
 */
import { Effect, Result } from "effect"
import { HttpServerRequest, type HttpServerResponse } from "effect/http"
import type { ChildProcessSpawner } from "effect/process"
import { type Input, type Model, modelJson, project, query } from "../../../meta/meta.ts"
import { marshal } from "../../../shared/json.ts"
import { type Entry, hasFiles } from "../../../library/library.ts"
import { can, importCapabilities, type Resolved } from "../../../runtime/capabilities.ts"
import { hasTask, modelKind, modelSource } from "../../../models/model.ts"
import { READ_LIBRARY, ReadError } from "../../../store/errors.ts"
import type { Voice } from "../../../store/records.ts"
import * as ApiError from "../../httpx/errors.ts"
import { readProblemsJSON } from "../../httpx/readproblems.ts"
import type { Handler } from "./handler.ts"
import { Reply } from "./reply.ts"
import { placementAPI, placementJSON } from "./placement.ts"
import { unloadAPI } from "./unload.ts"

type Req = HttpServerRequest.HttpServerRequest

const PREFIX = "/_localbase/models/"

/** %XX decoded to bytes (read as UTF-8); undefined for a bad escape. A + stays a +. */
export const pathUnescape = (s: string): string | undefined => {
  if (!s.includes("%")) return s
  const bytes: Array<number> = []
  const src = Buffer.from(s, "utf8")
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!
    if (c !== 0x25) {
      bytes.push(c)
      continue
    }
    const hex = src.subarray(i + 1, i + 3).toString("latin1")
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) return undefined
    bytes.push(parseInt(hex, 16))
    i += 2
  }
  return Buffer.from(bytes).toString("utf8")
}

const escapedPathOf = (url: string): string => {
  const q = url.search(/[?#]/)
  const target = q < 0 ? url : url.slice(0, q)
  // An absolute-form target carries its scheme and host.
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? new URL(target).pathname : target
}

/** The id below /_localbase/models/ that path ends with suffix after, if any. */
const below = (escaped: string, suffix: string): string | undefined => {
  const rest = escaped.startsWith(PREFIX) ? escaped.slice(PREFIX.length) : escaped
  if (!rest.endsWith(suffix)) return undefined
  const raw = rest.slice(0, rest.length - suffix.length)
  return raw === "" ? undefined : pathUnescape(raw)
}

/** An imported model. Its source leaves out a link or a local path, which models:read doesn't cover. */
const importedJSON = (e: Entry, caps: Resolved) => {
  const { kind, repo, revision } = modelSource(e.model)
  return {
    capabilities: caps.capabilities.map((c) => ({ id: c.id, source: c.source })),
    id: e.model.id,
    inputModalities: caps.inputModalities,
    installed: hasFiles(e),
    kind: modelKind(e.model),
    name: e.model.name,
    source: kind === "huggingface" ? { kind, repo, revision } : { kind },
    tasks: e.model.tasks,
    toolCalling: hasTask(e.model, "chat") ? (can(caps, "tool-calling") ?? null) : false
  }
}

const voicesOf = (h: Handler) =>
  Effect.map(Effect.result(h.opts.store.voices()), (r): ReadonlyArray<Voice> => (Result.isSuccess(r) ? r.success : []))

export const modelMetadata = (
  h: Handler
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, Req | ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const r = yield* HttpServerRequest.HttpServerRequest
    const escaped = escapedPathOf(r.url)
    const placementId = below(escaped, "/placement")
    if (placementId !== undefined) return yield* placementAPI(h, placementId)
    const admissionId = below(escaped, "/admission")
    if (admissionId !== undefined) {
      if (h.opts.admissionApi !== undefined) return yield* h.opts.admissionApi(admissionId)
      return new Reply().error(ApiError.routeDisabled())
    }
    const unloadId = below(escaped, "/unload")
    if (unloadId !== undefined) return yield* unloadAPI(h, unloadId)
    const reply = new Reply()
    if (r.method !== "GET") {
      // Checked here, not by the route table's gate: the method allowed depends on the path below the route.
      return reply.error(ApiError.methodNotAllowed("GET"))
    }
    const report = h.opts.reportReads
    const snapshot = h.llm.snapshot()
    const input: Input = {
      store: h.opts.store,
      rootDir: h.opts.root.dir,
      config: h.llm.config(),
      memory: h.opts.machine,
      voices: yield* voicesOf(h),
      snapshot,
      catalog: h.opts.catalog
    }
    if (escaped !== "/_localbase/models") {
      const rawId = escaped.startsWith(PREFIX) ? escaped.slice(PREFIX.length) : escaped
      const id = pathUnescape(rawId)
      if (rawId === "" || id === undefined) return reply.error(ApiError.routeDisabled())
      const spec = h.opts.catalog.byId(id)
      if (spec === undefined) return reply.error(ApiError.modelNotFound(id))
      const { model, problems } = yield* project(input, spec)
      for (const [k, v] of Object.entries(yield* report(problems))) reply.set(k, v)
      const placement = h.opts.placement
      if (problems.length === 0 && (spec.kind !== "llm" || placement === undefined)) {
        return reply.json(200, modelJson(model))
      }
      // device.placement is the split the loaded model runs with, or the next load's when it is not loaded.
      const out = JSON.parse(marshal(modelJson(model))) as Record<string, unknown> // a decoded object
      if (problems.length > 0) {
        out["degraded"] = true
        out["readProblems"] = readProblemsJSON(problems)
      }
      const dev = out["device"]
      if (typeof dev === "object" && dev !== null && spec.kind === "llm" && placement !== undefined) {
        const device = dev as Record<string, unknown> // a decoded object
        const loaded = h.llm.loadedPlacement(id)
        if (loaded !== undefined && loaded.placement !== undefined) {
          device["placement"] = placementJSON(loaded)
        } else {
          const next = yield* Effect.result(h.llm.previewPlacement(id, yield* placement.request(id)))
          if (Result.isSuccess(next) && next.success.placement !== undefined) {
            const pj = placementJSON(next.success)
            delete pj["plannedAt"]
            pj["preview"] = true
            device["placement"] = pj
          }
        }
      }
      return reply.json(200, out)
    }
    let data: Array<Model> = []
    const problems: Array<ReadError> = []
    for (const spec of h.opts.catalog.all()) {
      const projected = yield* project(input, spec)
      problems.push(...projected.problems)
      data.push(projected.model)
    }
    const params = new URL(r.url, "http://localhost").searchParams
    // A filter on fit can't place a model whose figure couldn't be read, so a filtered list says which.
    let unknown: Array<string> | undefined
    if (problems.length > 0) {
      const unfiltered = new URLSearchParams(params)
      unfiltered.delete("fit")
      unknown = query(data, unfiltered)
        .filter((m) => m.catalog.memory.fit.verdict === "unknown")
        .map((m) => m.id)
    }
    data = query(data, params)
    const library = h.opts.library
    const imports = library === undefined ? Result.succeed([]) : yield* Effect.result(library.imported())
    if (Result.isFailure(imports)) {
      problems.push(new ReadError({ step: "reading the imported models", cause: imports.failure, kind: READ_LIBRARY }))
    }
    const imported = []
    for (const e of Result.isSuccess(imports) ? imports.success : []) {
      const caps = yield* importCapabilities(h.opts.store, h.opts.catalog, e)
      if (caps.readProblem !== undefined) problems.push(caps.readProblem)
      imported.push(importedJSON(e, caps))
    }
    const mem = h.opts.memory
    const topo = mem?.topology()
    const snap = mem === undefined ? undefined : yield* mem.snapshot()
    const out: Record<string, unknown> = {
      data: data.map(modelJson),
      host: {
        memory: {
          accelerators: [],
          kind: topo === undefined || topo.unified ? "unified" : "discrete",
          system: {
            availableBytes: snap !== undefined && snap.available > 0 ? snap.available : null,
            capacityBytes: topo?.systemCapacity ?? 0
          }
        }
      },
      imported,
      object: "list"
    }
    if (problems.length > 0) {
      for (const [k, v] of Object.entries(yield* report(problems))) reply.set(k, v)
      out["degraded"] = true
      out["readProblems"] = readProblemsJSON(problems)
      out["unknown"] = unknown
    }
    return reply.json(200, out)
  })
