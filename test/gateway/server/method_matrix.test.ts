// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The methods each path takes, written out apart from the route table: any other is a 405 that lists them. */
import { expect, test } from "bun:test"
import { PERMISSIONS } from "../../../src/auth/auth.ts"
import { CHAT_MODEL, newGateway, raw } from "../gatewaytest.ts"
import { gatewayPatterns, isSignInPath, matrixPaths, TOKEN_ROUTES } from "./matrix.ts"

const JOB = "/v1/videos/00000000-0000-0000-0000-000000000000"
const MODEL = `/_localbase/models/${CHAT_MODEL}`
const VOICE = "/_localbase/voices/voice-000000000000"
const RUNS = "/_localbase/runs"
const TOOL_SERVER = "/_localbase/tools/ID"
const RESEARCH = "/_localbase/research/ID"

const TAKES: Readonly<Record<string, ReadonlyArray<string>>> = {
  "GET, HEAD": ["/health", "/health/ready", "/openapi.json", "/metrics", "/", "/app"],
  GET: [
    "/v1/models",
    `/v1/models/${CHAT_MODEL}`,
    `${JOB}/content`,
    "/_localbase/host",
    "/_localbase/backends",
    "/_localbase/auth-profiles",
    "/_localbase/models",
    MODEL,
    RUNS,
    `${VOICE}/audio`
  ],
  POST: [
    "/v1/responses",
    "/v1/chat/completions",
    "/v1/embeddings",
    "/v1/decisions",
    "/v1/systemone",
    "/v1/audio/speech",
    "/v1/audio/transcriptions",
    "/v1/audio/translations",
    "/v1/images/generations",
    "/v1/images/edits",
    "/v1/videos",
    `${JOB}/cancel`,
    `${MODEL}/unload`,
    `${RUNS}/v1/chat/completions`,
    `${RUNS}/v1/audio/transcriptions`,
    `${RUNS}/v1/audio/translations`,
    "/_localbase/model-discovery",
    "/_localbase/web-search/query",
    "/_localbase/web-search/page",
    `${RESEARCH}/start`,
    `${RESEARCH}/finish`,
    `${RESEARCH}/stop`,
    `${RESEARCH}/delivered`,
    "/_localbase/tools/ready",
    `${TOOL_SERVER}/refresh`,
    `${TOOL_SERVER}/call`
  ],
  "GET, POST": [
    "/_localbase/access-management",
    "/_localbase/api-keys",
    "/_localbase/hf-token",
    "/_localbase/local-sessions",
    "/_localbase/model-backend",
    "/_localbase/model-management",
    "/_localbase/default-chat-models",
    "/_localbase/model-imports",
    "/_localbase/update",
    "/_localbase/usage",
    "/_localbase/voices",
    "/_localbase/web-search",
    "/_localbase/research",
    "/_localbase/tools"
  ],
  PATCH: [`${TOOL_SERVER}/tool`],
  "PATCH, DELETE": [TOOL_SERVER],
  PUT: ["/_localbase/computer-name", "/_localbase/context-size"],
  "GET, DELETE": [JOB, RESEARCH],
  "GET, PATCH, DELETE": [VOICE],
  "GET, PUT, DELETE": [`${MODEL}/placement`]
}

test("every path refuses the methods it doesn't take, and says which it does", async () => {
  const g = await newGateway({ whole: true })
  const headers = { Authorization: "Bearer " + (await g.key(...PERMISSIONS)) }
  const takes = new Map(Object.entries(TAKES).flatMap(([allow, paths]) => paths.map((p) => [p, allow] as const)))
  const problems: Array<string> = []
  for (const [path, allow] of takes) {
    for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
      const r = await raw(g.listening.port, method, path, headers)
      const got = r.status === 405 ? r.headers.get("allow") : "taken"
      if (got !== (allow.split(", ").includes(method) ? "taken" : allow)) problems.push(`${method} ${path}: ${got}`)
      if (path.startsWith("/v1/") && r.status === 405 && method !== "HEAD" && r.error.code !== "method_not_allowed")
        problems.push(`${method} ${path}: ${r.body}`)
    }
  }
  const unlisted = [...matrixPaths(gatewayPatterns()).keys()].filter(
    (p) =>
      !takes.has(p) && !isSignInPath(p) && !TOKEN_ROUTES.includes(p) && !/run_x|not-a-voice|no-such|voices\/$/.test(p)
  )
  expect({ problems, unlisted }).toEqual({ problems: [], unlisted: ["/app/"] })
}, 60_000)
