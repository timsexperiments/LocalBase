// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Request bodies read for their known fields; other keys are ignored. */
import { DecodeError, decodeFields, type FieldKind } from "../../../auth/decode.ts"
import { validJSON } from "../../httpx/management.ts"

/** The fields, or undefined when the text is not one JSON object or a field has the wrong type. */
export const unmarshalFields = (
  text: string,
  fields: Readonly<Record<string, FieldKind>>
): Record<string, unknown> | undefined => {
  if (!validJSON(text)) return undefined
  try {
    return decodeFields(JSON.parse(text), fields, true)
  } catch (e) {
    if (e instanceof DecodeError) return undefined
    throw e
  }
}
