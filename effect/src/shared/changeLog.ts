// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The record of administrative changes: one line of ids (who, what action, what target) for each change
 * and each refusal, never emails, names, secrets, key material or request bodies. Past a budget they are
 * counted rather than written, so a caller can't flood the log.
 */
import { Effect } from "effect"
import { Sampler } from "../obs/sampler.ts"

/** What a refused request can put in the log: an action word and a key id. */
export const AUDIT_ACTION_RE = /^[a-z][a-z-]{0,39}$/
export const AUDIT_KEY_ID_RE = /^key_[0-9a-f-]{36}$/
/** What a change's target can be in the log; a refused request's must also name something this gateway knows. */
export const AUDIT_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/

export const CHANGE_AUDIT_EVERY_MS = 60_000
export const CHANGE_AUDIT_BURST = 20
/** How many actors a summary names; a change by anyone after those is in other_actors_count. */
export const CHANGE_AUDIT_ACTORS = 5

export const REFUSED_AUDIT_EVERY_MS = 60_000
export const REFUSED_AUDIT_BURST = 20

/** Who made a change: a principal's kind and id. */
export interface Actor {
  readonly kind: string
  readonly id: string
}

/** What a request changes, in ids only. */
export interface AuditedChange {
  readonly action: string
  readonly targetKind: string
  readonly targetId: string
}

/** What a summary says. */
export interface HeldChanges {
  readonly count: number
  readonly others: number
  readonly areas: string
  readonly actors: string
}

const NONE: HeldChanges = { count: 0, others: 0, areas: "", actors: "" }

/**
 * One budget for every limited area, with a count of what was held back in each and by whom. Its size
 * can't depend on a request: its area keys are the table's names, and it names at most
 * CHANGE_AUDIT_ACTORS actors between summaries.
 */
export class ChangeLimiter {
  readonly sampler = new Sampler(CHANGE_AUDIT_EVERY_MS, CHANGE_AUDIT_BURST)
  private held = new Map<string, number>()
  private actors = new Map<string, number>()
  private others = 0

  allow(now: number, area: string, actor: string): boolean {
    if (this.sampler.allow(now)) return true
    this.held.set(area, (this.held.get(area) ?? 0) + 1)
    if (actor !== "" && (this.actors.has(actor) || this.actors.size < CHANGE_AUDIT_ACTORS)) {
      this.actors.set(actor, (this.actors.get(actor) ?? 0) + 1)
    } else {
      this.others++
    }
    return false
  }

  /** What has been held back, once an interval has ended. */
  flush(now: number): HeldChanges {
    if (this.sampler.flush(now) === 0) return NONE
    return this.take()
  }

  /** Everything held back, the open interval's too: for the end. */
  drain(now: number): HeldChanges {
    this.sampler.drain(now)
    return this.take()
  }

  private take(): HeldChanges {
    const list = (m: ReadonlyMap<string, number>) =>
      [...m.entries()]
        .map(([name, n]) => `${name}=${n}`)
        .sort()
        .join(",")
    let count = 0
    for (const n of this.held.values()) count += n
    const out = { count, others: this.others, areas: list(this.held), actors: list(this.actors) }
    this.held = new Map()
    this.actors = new Map()
    this.others = 0
    return out
  }
}

/** How a summary names who made a change: the principal's id, or its kind when it has none. */
export const auditActorLabel = (kind: string, id: string): string => {
  const label = id === "" ? kind : id
  return AUDIT_TARGET_RE.test(label) ? label : ""
}

/** Says what was counted rather than logged, and whose. Nothing is dropped unmentioned. */
export const changeSummary = (held: HeldChanges): Effect.Effect<void> =>
  held.count > 0
    ? Effect.logWarning("Changes were counted rather than logged.").pipe(
        Effect.annotateLogs({
          event: "audit.changes-summary",
          count: held.count,
          areas: held.areas,
          actors: held.actors,
          other_actors_count: held.others,
          interval_seconds: Math.floor(CHANGE_AUDIT_EVERY_MS / 1000)
        })
      )
    : Effect.void

/** One gateway's budgets for change and refusal lines, shared by every route and page that changes things. */
export class ChangeLog {
  readonly limiter = new ChangeLimiter()
  readonly refusals = new Sampler(REFUSED_AUDIT_EVERY_MS, REFUSED_AUDIT_BURST)

  /** A change that was made. */
  changed(area: string, actor: Actor, change: AuditedChange): Effect.Effect<void> {
    return Effect.suspend(() => {
      const now = Date.now()
      if (!this.limiter.allow(now, area, auditActorLabel(actor.kind, actor.id))) return Effect.void
      const line = Effect.logInfo("Administration change.").pipe(
        Effect.annotateLogs({
          event: `audit.${area}-changed`,
          action: AUDIT_ACTION_RE.test(change.action) ? change.action : "",
          actor_kind: actor.kind,
          actor_id: actor.id,
          target_kind: change.targetKind,
          target_id: AUDIT_TARGET_RE.test(change.targetId) ? change.targetId : ""
        })
      )
      return Effect.andThen(changeSummary(this.limiter.flush(now)), line)
    })
  }

  /** A change that was refused. The target is already known to be safe to log. */
  refused(area: string, actor: Actor, change: AuditedChange, status: number, reason: string): Effect.Effect<void> {
    return Effect.suspend(() => {
      const now = Date.now()
      if (!this.refusals.allow(now)) return Effect.void
      return Effect.logWarning("Administration change refused.").pipe(
        Effect.annotateLogs({
          event: `audit.${area}-refused`,
          action: AUDIT_ACTION_RE.test(change.action) ? change.action : "",
          actor_kind: actor.kind,
          actor_id: actor.id,
          target_kind: change.targetKind,
          target_id: change.targetId,
          status,
          reason,
          held_back: this.refusals.flush(now)
        })
      )
    })
  }

  /** Writes what has been counted and not yet said: for once requests have stopped. */
  drain(): Effect.Effect<void> {
    return Effect.suspend(() => {
      const now = Date.now()
      const held = this.refusals.drain(now)
      const refusals =
        held > 0
          ? Effect.logWarning("Refused changes were counted rather than logged.").pipe(
              Effect.annotateLogs({ event: "audit.refused-summary", held_back: held })
            )
          : Effect.void
      return Effect.andThen(changeSummary(this.limiter.drain(now)), refusals)
    })
  }
}
