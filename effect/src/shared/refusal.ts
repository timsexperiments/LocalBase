// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** How a management operation says no. Handlers and pages turn these into their own answers. */
import { Data, Effect } from "effect"

/** A refusal with the management API's status and code; explanation only where the rule explains itself. */
export class Refused extends Data.TaggedError("Refused")<{
  readonly status: number
  readonly code: string
  readonly explanation?: string | undefined
  /** The request field at fault. */
  readonly param?: string | undefined
}> {
  override get message(): string {
    return this.explanation ?? this.code
  }
}

/** Something the operation reads or writes failed, so nothing can be said about the request. */
export class Unavailable extends Data.TaggedError("Unavailable")<{ readonly service: string }> {}

export const refused = (status: number, code: string, explanation?: string, param?: string) =>
  new Refused({ status, code, explanation, param })

/** A request this gateway can't act on, with why. */
export const invalid = (explanation?: string, param?: string) => refused(400, "validation_failed", explanation, param)

export const orUnavailable =
  (service: string) =>
  <A, E, R>(e: Effect.Effect<A, E, R>): Effect.Effect<A, Unavailable, R> =>
    Effect.mapError(e, () => new Unavailable({ service }))
