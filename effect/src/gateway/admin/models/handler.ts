// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the model routes share: who is asking, and the model management behind them. The routes are in the
 * files beside this one.
 */
import { Effect } from "effect"
import type { HttpServerRequest, HttpServerResponse } from "effect/http"
import type { Principal } from "../../../auth/auth.ts"
import type { Library } from "../../../library/library.ts"
import { type ManagementOptions, ModelManagement } from "../../../library/management.ts"
import type { Placement } from "../../../library/placementChange.ts"
import type { Controller } from "../../../memory/controller.ts"
import type { LLM } from "../../../runtime/llm.ts"
import { type Actor, ChangeLog } from "../../../shared/changeLog.ts"
import type { ReadError } from "../../../store/errors.ts"
import { principalFrom } from "../../httpx/principal.ts"

type Req = HttpServerRequest.HttpServerRequest

/** What a Handler needs from the gateway. */
export interface Options extends Omit<ManagementOptions, "changes"> {
  /** Where changes are recorded; undefined keeps a log of its own. */
  readonly changes?: ChangeLog | undefined
  /** undefined: no placement routes. */
  readonly placement?: Placement | undefined
  readonly memory?: Controller | undefined
  readonly memoryGb: number
  /** undefined: no imports or backend selections. */
  readonly library?: Library | undefined
  /** Who a request is from (default: the principal the gateway's auth resolved). */
  readonly caller?: Effect.Effect<Principal, never, Req> | undefined
  /** Whether a request is this machine's CLI with the instance token (default: never). */
  readonly localCli?: Effect.Effect<boolean, never, Req> | undefined
  /** A request's actor for the audit record. */
  readonly auditActor?: Effect.Effect<{ readonly kind: string; readonly id: string }, never, Req> | undefined
  /** An imported model's task ("" when there is none). */
  readonly importedTask?: ((id: string) => Effect.Effect<string, unknown>) | undefined
  /** Reports reads that failed; the headers to answer with (default: {@link reportReads}). */
  readonly reportReads?: ((problems: ReadonlyArray<ReadError>) => Effect.Effect<Record<string, string>>) | undefined
  /** Answers /_localbase/models/{id}/admission. */
  readonly admissionApi?: ((id: string) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, Req>) | undefined
  /** How long an unload waits for in-flight requests; 0 or undefined is UNLOAD_WAIT_MS. */
  readonly unloadWaitMs?: number | undefined
}

/** Logs each failed read and names the kinds in X-Localbase-Warning. */
export const reportReads = (problems: ReadonlyArray<ReadError>): Effect.Effect<Record<string, string>> =>
  Effect.gen(function* () {
    const kinds: Array<string> = []
    for (const p of problems) {
      if (!kinds.includes(p.kind)) kinds.push(p.kind)
      yield* Effect.logError("A listing is missing something it couldn't read.").pipe(
        Effect.annotateLogs({ event: "models.read-failed", step: p.step, error: p.message })
      )
    }
    return kinds.length > 0 ? { "x-localbase-warning": kinds.join(", ") } : {}
  })

/** Model management, discovery, imports and the /_localbase/models routes for one gateway. */
export class Handler {
  private constructor(
    readonly opts: Options,
    readonly management: ModelManagement
  ) {}

  static make(o: Options): Effect.Effect<Handler> {
    const management = ModelManagement.make({ ...o, changes: o.changes ?? new ChangeLog() })
    return Effect.map(management, (m) => new Handler(o, m))
  }

  /** The caller of the request being answered. */
  get caller(): Effect.Effect<Principal, never, Req> {
    return this.opts.caller ?? principalFrom
  }

  /** The caller as the change log names it. */
  get actor(): Effect.Effect<Actor, never, Req> {
    return this.opts.auditActor ?? Effect.map(this.caller, (p) => ({ kind: p.kind, id: p.id }))
  }

  get llm(): LLM {
    return this.opts.runtimes.llm
  }

  /** Waits for an accepted install to settle. Call it after the server stopped admitting requests. */
  waitManagementIdle(): Effect.Effect<void> {
    return this.management.idle()
  }

  stopManagement(graceMs: number): Effect.Effect<void> {
    return this.management.stop(graceMs)
  }
}
