// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** One detached run: its public state, its events, and what it holds while it is retained. */
import { randomBytes } from "node:crypto"
import { Deferred, Exit } from "effect"
import { emptyOutput, type RunOutput, snapshot } from "./output.ts"
import type { RunRecord } from "./record.ts"
import { CHAT_TARGET, isTerminal, listError, RUN_INTERRUPTED, type RunError, stamp } from "./runs.ts"

/** One event of a run's stream. */
export interface RunEvent {
  readonly id: number
  readonly name: string
  readonly data: string
}

/** 128 random bits. */
export const newRunID = (): string => "run_" + randomBytes(16).toString("hex")

export class Run implements RunRecord {
  id = ""
  object = "localbase.run"
  owner = ""
  target = ""
  label = ""
  model = ""
  status = ""
  reason = ""
  error: RunError | undefined = undefined
  requestId = ""
  createdAt = 0
  startedAt: number | undefined = undefined
  endedAt: number | undefined = undefined
  expiresAt: number | undefined = undefined
  events = 0

  output: RunOutput = emptyOutput()
  /** A media run's response body, never checkpointed. */
  result: Uint8Array | undefined = undefined
  resultType = ""
  /** Facts about the result that a header carries on /v1. */
  notes: Array<string> = []
  eventList: Array<RunEvent> = []
  bytes = 0
  /** What it counts towards RetainedRuns.held, besides its body. */
  held = 0
  /** Done and replaced on every event. */
  notify: Deferred.Deferred<void> = Deferred.makeUnsafe<void>()
  /** Done when the run ends. */
  readonly done: Deferred.Deferred<void> = Deferred.makeUnsafe<void>()
  /** Ends its inner request. */
  cancel: (() => void) | undefined = undefined
  stopStatus = ""
  stopReason = ""
  /** The inference's terminal source. */
  source = ""
  queuedSeen = false
  /** Read back from a checkpoint after a restart. */
  restored = false
  /** The size of the request body while the inner request holds it. */
  body = 0
  /** Deleted, perhaps before it ended. */
  dismissed = false
  /** When its checkpoint was last saved. */
  saved = 0

  constructor(fields: Partial<RunRecord> = {}) {
    Object.assign(this, fields)
  }

  /** A run read back from its checkpoint. */
  static restored(record: RunRecord, output: RunOutput): Run {
    const r = new Run(record)
    r.output = output
    r.restored = true
    Deferred.doneUnsafe(r.done, Exit.void)
    return r
  }

  terminal(): boolean {
    return isTerminal(this.status)
  }

  expired(now: number): boolean {
    return this.terminal() && this.expiresAt !== undefined && now >= this.expiresAt
  }

  /** Cancels an active run with a final status. The first stop wins. */
  stop(status: string, reason: string): void {
    if (this.terminal() || this.stopStatus !== "" || this.cancel === undefined) return
    this.stopStatus = status
    this.stopReason = reason
    this.cancel()
  }

  /** Records how the run ended, and its last events. */
  end(status: string, reason: string, at: number, retention: number): void {
    this.endedAt = at
    this.expiresAt = at + retention
    this.setStatus(status, reason)
    this.emit("end", JSON.stringify(this.view(false)))
  }

  /**
   * Appends an event and wakes the readers once the step that emitted it is over, so none sees a
   * finished run without its end event.
   */
  emit(name: string, data: string): void {
    this.eventList.push({ id: this.eventList.length + 1, name, data })
    const woken = this.notify
    this.notify = Deferred.makeUnsafe<void>()
    queueMicrotask(() => Deferred.doneUnsafe(woken, Exit.void))
  }

  setStatus(status: string, reason: string): void {
    this.status = status
    this.reason = reason
    this.emit("status", JSON.stringify(reason === "" ? { status } : { status, reason }))
  }

  lastEventID(): number {
    return this.restored ? this.events + 2 : this.eventList.length // snapshot, end
  }

  /** Its entry in the run list: no output or request text. */
  listItem(): Record<string, unknown> {
    const item: Record<string, unknown> = {
      id: this.id,
      target: this.target,
      label: this.label,
      model: this.model,
      status: this.status,
      createdAt: stamp(this.createdAt),
      startedAt: stamp(this.startedAt),
      endedAt: stamp(this.endedAt)
    }
    if (this.reason !== "") item["reason"] = this.reason
    if (this.error !== undefined) item["error"] = listError(this.error)
    return item
  }

  /** The public run object. */
  view(withOutput: boolean): Record<string, unknown> {
    const v: Record<string, unknown> = {
      id: this.id,
      object: "localbase.run",
      target: this.target,
      label: this.label,
      model: this.model,
      status: this.status,
      error: listError(this.error) ?? null,
      createdAt: stamp(this.createdAt),
      startedAt: stamp(this.startedAt),
      endedAt: stamp(this.endedAt),
      expiresAt: stamp(this.expiresAt),
      lastEventId: this.lastEventID(),
      resumable: false
    }
    if (this.reason !== "") v["reason"] = this.reason
    if (this.requestId !== "") v["requestId"] = this.requestId
    if (this.status === RUN_INTERRUPTED) {
      v["continuation"] = {
        by: "client",
        message:
          "LocalBase does not keep the request, so it cannot resume this run. To continue, send the conversation " +
          "again with the partial reply."
      }
    }
    if (withOutput && this.target === CHAT_TARGET) v["output"] = snapshot(this.output)
    if (this.result !== undefined) {
      const res: Record<string, unknown> = {
        contentType: this.resultType,
        bytes: this.result.length,
        url: "/_localbase/runs/" + this.id + "/result"
      }
      if (this.notes.length > 0) res["notes"] = [...this.notes]
      v["result"] = res
    }
    return v
  }

  /** What a stream has yet to send. */
  eventsAfter(after: number): {
    readonly pending: ReadonlyArray<RunEvent>
    readonly notify: Deferred.Deferred<void>
    readonly ended: boolean
    readonly total: number
  } {
    const pending = after >= 0 && after < this.eventList.length ? this.eventList.slice(after) : []
    return {
      pending,
      notify: this.notify,
      ended: this.terminal() && this.endedAt !== undefined,
      total: this.eventList.length
    }
  }
}
