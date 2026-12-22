// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A failed store read, as our own routes report it. */
import type { ReadError } from "../../store/errors.ts"

export const readProblemsJSON = (
  problems: ReadonlyArray<ReadError>
): Array<{ readonly step: string; readonly reason: string }> =>
  problems.map((p) => ({ step: p.step, reason: p.reason() }))
