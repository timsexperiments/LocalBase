// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Writes a command's audit records to a root's log, in the line the gateway writes
 * for the same change: same event, same action word, same target, ids only. A record that can't be
 * written doesn't stop the command, which has already made its change, but it is reported, on the
 * command's warnings and in its result.
 */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { type Policy, revision } from "../auth/policy.ts"
import { Handler, LevelInfo } from "../obs/handler.ts"
import { Sink, type Writer } from "../obs/sink.ts"
import type { Root } from "../root/root.ts"
import { metadataFor } from "../service/service.ts"
import { type APIKey, createAPIKey, deleteAPIKey } from "../store/keys.ts"
import { printable } from "../termsafe/termsafe.ts"

/** One attribute of a record: key and value. */
export type Attr = readonly [string, unknown]

const errnoOf = (err: unknown): string | undefined => {
  for (let e: unknown = err, i = 0; e !== undefined && e !== null && i < 16; i++) {
    if (typeof e === "object" && "code" in e && typeof e.code === "string") return e.code
    e = typeof e === "object" && "cause" in e ? e.cause : undefined
  }
  return undefined
}

/**
 * What went wrong, from a short list. An error's own text is never shown, as it can hold anything:
 * the warning goes to a terminal and to whatever captures it.
 */
export const failureClass = (err: unknown): string => {
  switch (errnoOf(err)) {
    case "EACCES":
    case "EPERM":
      return "permission-denied"
    case "ENOSPC":
    case "EDQUOT":
      return "disk-full"
    case "ENOENT":
      return "missing"
    case "ENOTDIR":
    case "EISDIR":
    case "EEXIST":
      return "not-a-file"
  }
  return "write-failed"
}

/** What a target can be in the log, as on the routes. */
const TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/

/** Goes in a command's result when the result isn't a map. */
export interface Outcome {
  readonly auditWritten?: boolean
  readonly auditError?: string
}

/** Who made a change: the command line ({@link cliActor}), or a gateway principal's kind and id. */
export interface Actor {
  readonly kind: string
  readonly id: string
}

/** The command line. It has no id, and its lines say so with an empty actor_id. */
export const cliActor = (): Actor => ({ kind: "cli", id: "" })

/** One audit line, its message and attributes, for whichever log writes it. */
export interface Event {
  readonly message: string
  readonly attrs: ReadonlyArray<Attr>
}

/**
 * Ending local sessions: who, how many, and the session's id when one session is named (none for all
 * of them, with any unused link).
 */
export const localSessionsRevokedEvent = (by: Actor, sessionId: string, count: number): Event => {
  const attrs: Array<Attr> = [
    ["event", "audit.local-sessions-revoked"],
    ["actor_kind", by.kind],
    ["actor_id", by.id]
  ]
  if (sessionId !== "") attrs.push(["session_id", sessionId])
  attrs.push(["count", count])
  return { message: "Local sessions revoked.", attrs }
}

/**
 * A model's backend being set, reset (backend "") or chosen at import: the action is "set", "reset"
 * or "import". Ids only.
 */
export const backendChangedEvent = (by: Actor, action: string, modelId: string, backend: string): Event => ({
  message: "Administration change.",
  attrs: [
    ["event", "audit.model-backend-changed"],
    ["action", action],
    ["actor_kind", by.kind],
    ["actor_id", by.id],
    ["target_kind", "model"],
    ["target_id", modelId],
    ["backend_id", backend]
  ]
})

/** What a restore did with the root's keys. Counts and key ids only. */
export interface Restored {
  readonly secretsIncluded: boolean
  readonly revocationsKept: number
  readonly keysKept: number
  readonly keysLeftOut: number
  readonly keysHeldBack: number
  /** The ids of the keys the restore brought back. */
  readonly keysBroughtBack: ReadonlyArray<string>
}

/**
 * Where a command's audit records go: the log of one root. It remembers whether a record couldn't be
 * written, for the command's result.
 */
export class Log {
  /** Why an audit record of this command wasn't written, as {@link failureClass} says it. */
  failure = ""

  /**
   * @param warnings where a record that couldn't be written is reported; stderr when undefined.
   * @param openSink opens the root's log (tests: one that fails); Sink.openSync by default.
   */
  constructor(
    readonly root: Root,
    readonly warnings?: Writer,
    readonly openSink: (dir: string) => Sink = (dir) => Sink.openSync(dir)
  ) {}

  private fail(err: unknown): void {
    this.failure = failureClass(err)
    const w = this.warnings ?? process.stderr
    w.write(
      `Warning: this change was made, but its audit record could not be written: ${this.failure} (${printable(this.root.logsDir)})\n`
    )
  }

  private recordSync(message: string, attrs: ReadonlyArray<Attr>): void {
    let sink: Sink
    try {
      sink = this.openSink(this.root.logsDir)
    } catch (e) {
      this.fail(e)
      return
    }
    try {
      new Handler(sink, LevelInfo).handle({ time: new Date(), level: LevelInfo, message, attrs })
      const err = sink.auditErr()
      if (err !== undefined && err !== null) this.fail(err)
    } catch (e) {
      this.fail(e)
    } finally {
      sink.close() // the event is written; a failed close changes nothing
    }
  }

  /**
   * Writes one audit event to the root's log, as the gateway does. Failing to log does not stop the
   * command, but it does say so. Attributes are ids only.
   */
  record(message: string, ...attrs: ReadonlyArray<Attr>): Effect.Effect<void> {
    return Effect.sync(() => this.recordSync(message, attrs)).pipe(Effect.withSpan("audit.record"))
  }

  private write(e: Event): Effect.Effect<void> {
    return this.record(e.message, ...e.attrs)
  }

  /** A change of this binary: versions, the new file's short checksum, and how it ended. */
  upgrade(event: string, from: string, to: string, sha256: string, outcome: string): Effect.Effect<void> {
    return this.record(
      "Administration change.",
      ["event", event],
      ["action", event.startsWith("audit.upgrade-") ? event.slice("audit.upgrade-".length) : event],
      ["actor_kind", "cli"],
      ["actor_id", ""],
      ["from_version", from],
      ["to_version", to],
      ["build", sha256.length > 12 ? sha256.slice(0, 12) : sha256],
      ["outcome", outcome]
    )
  }

  /**
   * Records how starting, stopping or restarting the service ended: who, which root, which service, whether
   * it worked. The change ends as it did.
   */
  serviceChange<A, E, R>(
    change: "started" | "stopped" | "restarted",
    effect: Effect.Effect<A, E, R>,
    ...attrs: ReadonlyArray<Attr>
  ): Effect.Effect<A, E, R> {
    const self = this
    const record = (ok: boolean) =>
      Effect.gen(function* () {
        const meta = yield* Effect.option(metadataFor(self.root.dir))
        yield* self.record(
          "Administration change.",
          ["event", "audit.service-" + change],
          ["action", change],
          ["actor_kind", "cli"],
          ["actor_id", ""],
          ["root", self.root.dir],
          ["service_id", meta._tag === "Some" ? meta.value.serviceId : ""],
          ["result", ok ? "ok" : "failed"],
          ...attrs,
          ...(change === "stopped" ? [["disabled", ok] as const] : [])
        )
      })
    return effect.pipe(
      Effect.tapError(() => record(false)),
      Effect.tap(() => record(true))
    )
  }

  /**
   * A change made from the command line, in the line the route for the same change writes. Unlike a
   * route it isn't rate limited.
   */
  change(area: string, action: string, targetKind: string, targetId: string, ...attrs: ReadonlyArray<Attr>) {
    return this.record(
      "Administration change.",
      ["event", `audit.${area}-changed`],
      ["action", action],
      ["actor_kind", "cli"],
      ["actor_id", ""],
      ["target_kind", targetKind],
      // from a file someone else may have written: the same rule as the routes
      ["target_id", TARGET_RE.test(targetId) ? targetId : ""],
      ...attrs
    )
  }

  /** Names the key and the permissions it now has, never its secret. */
  keyChange(action: string, k: APIKey, ...attrs: ReadonlyArray<Attr>) {
    return this.change("api-key", action, "api-key", k.id, ["scopes", k.scopes.join(",")], ...attrs)
  }

  /** What the result says about this command's records. */
  outcome(): Outcome {
    return this.failure === "" ? {} : { auditWritten: false, auditError: this.failure }
  }

  /** Says in a --json result that a record of this command couldn't be written. */
  withResult<A extends Record<string, unknown>>(data: A): A {
    if (this.failure !== "") Object.assign(data, { auditWritten: false, auditError: this.failure })
    return data
  }

  /** Names the policy by its revision: it holds addresses, which don't go in the log. */
  policyApplied(p: Policy | undefined) {
    return this.change("access", "apply-policy", "policy", revision(p) ?? "")
  }

  /** A local sign-in link: its id (never the token) and whether an unused one was replaced. */
  localLinkIssued(linkId: string, forced: boolean) {
    return this.record(
      "Local sign-in link issued.",
      ["event", "audit.local-login-issued"],
      ["link_id", linkId],
      ["actor_kind", "cli"],
      ["forced", forced]
    )
  }

  /** Ending every local session (and any unused link): how many, with no session id. */
  localSessionsRevoked(count: number) {
    return this.write(localSessionsRevokedEvent(cliActor(), "", count))
  }

  /** Ending one local session: the same event, with its session_id, and a count of 1. */
  localSessionRevoked(sessionId: string) {
    return this.write(localSessionsRevokedEvent(cliActor(), sessionId, 1))
  }

  /** Ending every session, of every kind: how many. */
  sessionsRevoked(count: number) {
    return this.record(
      "All sessions revoked.",
      ["event", "audit.sessions-revoked"],
      ["actor_kind", "cli"],
      ["count", count]
    )
  }

  /** A model's backend being set, reset or chosen at import. */
  backendChanged(action: string, modelId: string, backend: string) {
    return this.write(backendChangedEvent(cliActor(), action, modelId, backend))
  }

  /** A backend definition being added. */
  backendRegistered(id: string) {
    return this.backend("audit.backend-registered", "add", id)
  }

  /** A backend definition being removed. */
  backendRemoved(id: string) {
    return this.backend("audit.backend-removed", "remove", id)
  }

  private backend(event: string, action: string, id: string) {
    return this.record(
      "Administration change.",
      ["event", event],
      ["action", action],
      ["actor_kind", "cli"],
      ["target_kind", "backend"],
      ["target_id", id],
      ["backend_id", id]
    )
  }

  /** A backup being written: whether it holds secrets, and its size. */
  backupCreated(secretsIncluded: boolean, bytes: number) {
    return this.record(
      "backup.created",
      ["event", "backup.created"],
      ["category", "audit"],
      ["component", "backup"],
      ["secretsIncluded", secretsIncluded],
      ["bytes", bytes]
    )
  }

  /** A backup being restored into this root. */
  backupRestored(r: Restored) {
    return this.record(
      "backup.restored",
      ["event", "backup.restored"],
      ["category", "audit"],
      ["component", "backup"],
      ["secretsIncluded", r.secretsIncluded],
      ["revocationsKept", r.revocationsKept],
      ["keysKept", r.keysKept],
      ["keysLeftOut", r.keysLeftOut],
      ["keysHeldBack", r.keysHeldBack],
      ["keysBroughtBack", r.keysBroughtBack.join(",")]
    )
  }

  /**
   * Creates a key a command uses for a while: named, with scopes, expiring in a day, its creation
   * audited with purpose. `end` deletes it and audits that; its error is the delete's, and on one the
   * key stays until it expires.
   */
  temporaryKey(sql: SqlClient.SqlClient, name: string, scopes: ReadonlyArray<string>, purpose: string) {
    const self = this
    return Effect.gen(function* () {
      const { key, raw } = yield* createAPIKey(sql, name, scopes, 1)
      yield* self.keyChange("create", key, ["purpose", purpose])
      const end = Effect.gen(function* () {
        yield* deleteAPIKey(sql, key.id)
        yield* self.keyChange("delete", key, ["purpose", purpose])
      })
      return { key, raw, end }
    }).pipe(Effect.withSpan("audit.temporaryKey"))
  }
}

/** The audit log of root, reporting a record it couldn't write to warnings. */
export const make = (root: Root, warnings?: Writer): Log => new Log(root, warnings)
