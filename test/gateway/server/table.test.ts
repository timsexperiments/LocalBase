// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What follows from the route table: usage labels, what the browser may call, telemetry names and audit classes. */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { canonicalRoute } from "../../../src/obs/event.ts"
import { allowedUIRoute, routeSpecs, usageRoutes } from "../../../src/gateway/table.ts"
import { newGateway } from "../gatewaytest.ts"
import { gatewayPatterns, MATRIX_METHODS, matrixPaths } from "./matrix.ts"

test("usage labels come from the route table", () => {
  expect(Object.fromEntries(usageRoutes())).toEqual({
    "/v1/responses": "chat",
    "/v1/chat/completions": "chat",
    "/v1/embeddings": "embeddings",
    "/v1/decisions": "decision",
    "/v1/systemone": "decision",
    "/v1/audio/speech": "speech",
    "/v1/audio/transcriptions": "transcription",
    "/v1/audio/translations": "translation",
    "/v1/images/generations": "image",
    "/v1/images/edits": "image-edit",
    "/v1/videos": "video"
  })
})

test.each([false, true])("the table is what is registered, with a UI: %p", async (ui) => {
  const g = await newGateway(ui ? { ui: () => Effect.succeed(new Response("ui")) } : {})
  const table = routeSpecs(ui).map((r) => r.pattern)
  expect(g.server.routes).toEqual(table)
  expect(new Set(table).size).toBe(table.length)
  expect([table.includes("/app"), table.at(-1)]).toEqual([ui, "/"])
})

test("every route has a telemetry name", () => {
  const path = (pattern: string) =>
    pattern
      .slice(pattern.indexOf(" ") + 1)
      .replaceAll("...}", "}")
      .replace(/\{\$\}$/, "")
  const unnamed = routeSpecs(true).filter((r) => canonicalRoute(path(r.pattern)).route === "unmatched-route")
  expect(unnamed).toEqual([])
})

/** Everything a page may call through /app/api, apart from the table so a change to either is noticed. */
const BROWSER_MAY = `
GET /_localbase/access-management
POST /_localbase/access-management
GET /_localbase/api-keys
POST /_localbase/api-keys
GET /_localbase/model-management
POST /_localbase/model-management
GET /_localbase/hf-token
POST /_localbase/hf-token
GET /_localbase/local-sessions
POST /_localbase/local-sessions
GET /_localbase/usage
POST /_localbase/usage
GET /_localbase/update
POST /_localbase/update
GET /_localbase/model-backend
POST /_localbase/model-backend
GET /_localbase/model-imports
POST /_localbase/model-imports
GET /_localbase/backends
GET /_localbase/auth-profiles
GET /_localbase/host
PUT /_localbase/computer-name
POST /_localbase/model-discovery
GET /_localbase/models
POST /_localbase/models/ID/unload
GET /_localbase/models/ID/admission
GET /_localbase/voices
POST /_localbase/voices
GET /_localbase/voices/ID
PATCH /_localbase/voices/ID
DELETE /_localbase/voices/ID
GET /_localbase/voices/ID/audio
GET /_localbase/runs
GET /_localbase/runs/ID
DELETE /_localbase/runs/ID
GET /_localbase/runs/ID/events
POST /_localbase/runs/ID/cancel
GET /_localbase/runs/ID/result
GET /_localbase/tools
POST /_localbase/tools/ready
PATCH /_localbase/tools/ID/tool
POST /_localbase/tools/ID/call
POST /_localbase/web-search/query
POST /_localbase/web-search/page
GET /_localbase/research
POST /_localbase/research
GET /_localbase/research/ID
DELETE /_localbase/research/ID
POST /_localbase/research/ID/start
POST /_localbase/research/ID/finish
POST /_localbase/research/ID/stop
POST /_localbase/research/ID/delivered
POST /_localbase/runs/v1/chat/completions
POST /_localbase/runs/v1/systemone
POST /_localbase/runs/v1/images/generations
POST /_localbase/runs/v1/images/edits
POST /_localbase/runs/v1/audio/speech
POST /_localbase/runs/v1/audio/transcriptions
POST /_localbase/runs/v1/audio/translations
POST /v1/chat/completions
POST /v1/embeddings
POST /v1/systemone
POST /v1/images/generations
POST /v1/images/edits
POST /v1/audio/speech
POST /v1/audio/transcriptions
POST /v1/videos
GET /v1/videos/ID
DELETE /v1/videos/ID
GET /v1/videos/ID/content
POST /v1/videos/ID/cancel
`
  .trim()
  .split("\n")

test("a page may call exactly what is listed", () => {
  const listed = [...new Set(BROWSER_MAY.map((line) => line.slice(line.indexOf(" ") + 1)))]
  const likeAnId = /no-such-model|run_x|voice-0|not-a-voice|qwen|0000-/
  const tried = new Set([
    ...listed,
    ...listed.flatMap((p) => ["/" + p, p.toUpperCase(), p.replaceAll("/", "%2F"), p.replace("/", "/../")]),
    ...[...matrixPaths(gatewayPatterns()).keys()].filter((p) => !likeAnId.test(p)),
    "/_localbase/voices/ID/x",
    "/_localbase/voices/a/b/audio",
    "/_localbase/models/ID",
    "/_localbase/models/ID/placement",
    "/_localbase/models/a/b/unload",
    "/_localbase/models//unload",
    "/_localbase/research/",
    "/_localbase/research/ID/x",
    "/_localbase/research/ID/stop/x",
    "/_localbase/runs/",
    "/_localbase/runs/ID/x",
    "/_localbase/runs/ID/events/x",
    "/_localbase/runs/v1/",
    "/_localbase/runs/v1/embeddings",
    "/_localbase/runs/v1/videos",
    "/v1/videos/",
    "/v1/videos/a/b"
  ])
  const allowed = [...tried].flatMap((p) =>
    [...MATRIX_METHODS, "get", "PROPFIND"].filter((m) => allowedUIRoute(m, p)).map((m) => `${m} ${p}`)
  )
  expect(allowed.sort()).toEqual(BROWSER_MAY.sort())
})
