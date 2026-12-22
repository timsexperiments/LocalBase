// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The served OpenAPI document: assets/openapi.json with the build's version. */
import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { createHash } from "node:crypto"
import OPENAPI_SOURCE from "../../assets/openapi.json" with { type: "text" }
import { Version } from "../version/version.ts"
import type { Route } from "./audit.ts"
const openAPIServed = (() => {
  let cached: { readonly body: string; readonly etag: string } | undefined
  return () => {
    if (cached !== undefined) return cached
    const raw: unknown = OPENAPI_SOURCE
    const text = typeof raw === "string" ? raw : JSON.stringify(raw, null, 2)
    const doc = JSON.parse(text)
    doc.info.version = Version
    const body = JSON.stringify(doc)
    const sum = createHash("sha256").update(body).digest("hex").slice(0, 32)
    cached = { body, etag: `"${sum}"` }
    return cached
  }
})()

export const openAPI: Route = Effect.gen(function* () {
  const req = yield* HttpServerRequest.HttpServerRequest
  const { body, etag } = openAPIServed()
  const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-cache", etag }
  if (req.headers["if-none-match"] === etag) return HttpServerResponse.empty({ status: 304, headers })
  if (req.method === "HEAD") return HttpServerResponse.empty({ status: 200, headers })
  return HttpServerResponse.text(body, { status: 200, headers })
})
