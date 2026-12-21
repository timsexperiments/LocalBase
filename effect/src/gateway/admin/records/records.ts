// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The host, computer name, usage, update and voices routes for one gateway
 * (internal/gateway/admin/records). Each route reads the request from `HttpServerRequest` and answers
 * an `HttpServerResponse`; none fails.
 */
import type { Effect } from "effect"
import { admissionAPI, computerNameAPI, hostAPI } from "./host.ts"
import type { Options, Request, Response, Spawner } from "./options.ts"
import { updateAPI } from "./update.ts"
import { usageAPI } from "./usage.ts"
import { voicesAPI } from "./voices.ts"

export type { LLMRuntime, Options, RuntimeSet, ServiceRuntime, UsageOwner } from "./options.ts"
export { COMPUTER_NAME_KEY } from "./host.ts"
export { VOICE_MULTIPART_OVERHEAD } from "./voices.ts"

export class Handler {
  constructor(readonly opts: Options) {}

  /** GET /_localbase/host (models:read, checked by the route table). */
  get hostAPI(): Effect.Effect<Response> {
    return hostAPI(this.opts)
  }

  /** PUT /_localbase/computer-name (models:manage). */
  get computerNameAPI(): Effect.Effect<Response, never, Request> {
    return computerNameAPI(this.opts)
  }

  /** GET /_localbase/models/{id}/admission. */
  admissionAPI(id: string): Effect.Effect<Response, never, Request | Spawner> {
    return admissionAPI(this.opts, id)
  }

  /** /_localbase/usage */
  get usageAPI(): Effect.Effect<Response, never, Request> {
    return usageAPI(this.opts)
  }

  /** /_localbase/update */
  get updateAPI(): Effect.Effect<Response, never, Request> {
    return updateAPI(this.opts)
  }

  /** /_localbase/voices and below. */
  get voicesAPI(): Effect.Effect<Response, never, Request> {
    return voicesAPI(this.opts)
  }
}
