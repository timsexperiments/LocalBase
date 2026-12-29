// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Data } from "effect"

export type Reason =
  | "tool_server_unreachable"
  | "tool_server_sign_in"
  | "tool_server_refused"
  | "tool_server_busy"
  | "tool_server_failed"
  | "tool_server_slow"

/** A tool server that failed, in words of our own: never an address, a secret, an input or a result. */
export class ToolError extends Data.TaggedError("ToolError")<{
  readonly code: Reason
  readonly message: string
  /** The address is on this computer's own network, and wasn't to be reached. Only for someone who may know. */
  readonly ownNetwork?: boolean
}> {}

export const toolError = (code: Reason, message: string) => new ToolError({ code, message })
