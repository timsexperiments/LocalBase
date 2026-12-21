// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The service manager's failures (internal/service's Error). */
import { Data } from "effect"

/** A service-manager failure: operational, exit 1. The message is Go's. */
export class ServiceError extends Data.TaggedError("ServiceError")<{ readonly message: string }> {}

/** WaitStopped giving up, saying what is left. */
export class StillRunningError extends Data.TaggedError("StillRunningError")<{ readonly message: string }> {}
