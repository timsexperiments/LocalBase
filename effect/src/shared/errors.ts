// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { isObject } from "./guards.ts"

/** The message of anything thrown or failed with. */
export const errorText = (e: unknown): string =>
  isObject(e) && typeof e["message"] === "string" ? e["message"] : String(e)
