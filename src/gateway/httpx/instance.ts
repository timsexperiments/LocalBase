// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { constantTimeEqual } from "../../auth/auth.ts"
import { type HeaderSource, header } from "../../auth/web.ts"
import type { Owner } from "../../root/lock.ts"

/** Whether a request carries this instance's token. Constant time; no token can match "none". */
export const instanceTokenMatches = (o: Owner | undefined, headers: HeaderSource): boolean =>
  o !== undefined &&
  o.instanceToken !== "" &&
  constantTimeEqual(header(headers, "X-Localbase-Instance-Token"), o.instanceToken)
