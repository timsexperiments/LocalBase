// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Counts finished requests and video jobs into the hourly usage totals. */
import { Effect } from "effect"
import { createHash } from "node:crypto"
import { authenticated, type Principal } from "../auth/auth.ts"
import { LOCAL_OWNER_ID } from "../auth/local.ts"
import { importTask } from "../models/model.ts"
import { errorText } from "../shared/errors.ts"
import type { UsageOwner } from "./admin/records/records.ts"
import { logAt } from "./audit.ts"
import type { Config } from "./config.ts"
import type { Recorder } from "./httpx/recorder.ts"
import { usageRoutes } from "./table.ts"

export class UsageCounter {
  constructor(private readonly cfg: Config) {}

  /** Who to count a request under. A browser identity is its opaque owner hash, never an email or a name. */
  principal(p: Principal | undefined): UsageOwner {
    if (this.cfg.noAuth) return { kind: "no-auth", id: "no-auth", ok: true }
    if (p === undefined || !authenticated(p)) return { kind: "", id: "", ok: false }
    switch (p.kind) {
      case "api-key":
        return { kind: "api-key", id: p.id, ok: true }
      case "environment":
        return { kind: "environment", id: "environment", ok: true }
      case "browser-session":
        if (p.id === LOCAL_OWNER_ID) return { kind: "local", id: "local", ok: true }
        if (p.id.startsWith("browser:")) return { kind: "browser", id: p.id, ok: true }
        return { kind: "browser", id: "browser:" + createHash("sha256").update(p.id).digest("hex"), ok: true }
    }
    return { kind: "", id: "", ok: false }
  }

  /** An imported model's LLM task, or "" when id isn't an imported LLM. A failure is the library's. */
  importedTask(id: string): Effect.Effect<string, unknown> {
    const lib = this.cfg.library
    if (lib === undefined) return Effect.succeed("")
    return Effect.map(lib.importedById(id), (e) => (e === undefined ? "" : importTask(e.model)))
  }

  /** Only an id the gateway knows is stored, so a string a client typed never lands in the table. */
  private knownModel(id: string): Effect.Effect<boolean> {
    if (id === "") return Effect.succeed(false)
    if (this.cfg.catalog.byId(id) !== undefined) return Effect.succeed(true)
    return Effect.matchEffect(this.importedTask(id), {
      onFailure: (err) =>
        logAt("error", "Could not read the imported models.", {
          event: "models.read-failed",
          step: "reading the imported models",
          error: errorText(err)
        }).pipe(Effect.as(false)),
      onSuccess: (t) => Effect.succeed(t !== "")
    })
  }

  /** Counts a finished request. It never fails one. */
  request(rec: Recorder, label: string, status: number, durationMs: number): Effect.Effect<void> {
    const usage = this.cfg.usage
    if (usage === undefined) return Effect.void
    const route = usageRoutes().get(label)
    if (route === undefined) return Effect.void
    const who = this.principal(rec.auth)
    if (!who.ok) return Effect.void
    if (route === "video" && rec.status === 202) return Effect.void // the job counts once, when it ends
    const self = this
    return Effect.gen(function* () {
      const n = rec.usage
      let st = status
      // A stream that fails after it started has already sent 200.
      if (n.outcome === "error") st = n.status < 400 ? 502 : n.status
      else if (n.outcome === "cancelled") st = 499
      let model = n.model
      if (!n.trusted && !(yield* self.knownModel(model))) model = ""
      yield* usage.add({
        kind: who.kind,
        principal: who.id,
        route,
        model,
        status: st,
        durationMs,
        queueWaitMs: n.queue,
        inputTokens: n.in,
        outputTokens: n.out,
        hasTokens: n.hasTokens
      })
    })
  }

  /** Counts a video job when it ends: the only place a job is counted. */
  videoJob(p: Principal | undefined, model: string, status: number, durationMs: number): Effect.Effect<void> {
    const usage = this.cfg.usage
    if (usage === undefined) return Effect.void
    const who = this.principal(p)
    if (!who.ok) return Effect.void
    return usage.add({ kind: who.kind, principal: who.id, route: "video", model, status, durationMs })
  }
}
