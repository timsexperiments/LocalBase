// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What our own routes say about a store read that failed (internal/gateway/httpx/readproblems.go). */
import type { ReadError } from "../../store/errors.ts"

export const readProblemsJSON = (
  problems: ReadonlyArray<ReadError>
): Array<{ readonly step: string; readonly reason: string }> =>
  problems.map((p) => ({ step: p.step, reason: p.reason() }))
