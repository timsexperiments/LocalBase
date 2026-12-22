// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The served OpenAPI document: the file in internal/gateway, patched at runtime. */
import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { createHash } from "node:crypto"
import OPENAPI_SOURCE from "../../../internal/gateway/openapi.json" with { type: "text" }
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
    doc.paths["/v1/decisions"] = {
      post: {
        tags: ["Inference"],
        operationId: "createDecision",
        summary: "Answer predicate, choice and score questions",
        description:
          "Requires inference:decision. Supply a string or a single user message with text, JSON or inline images. Use string choice values. The Jev format remains available at /v1/systemone.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["model", "input", "questions"],
                properties: {
                  model: { type: "string" },
                  input: { oneOf: [{ type: "string" }, { type: "array", items: { type: "object" } }] },
                  questions: {
                    type: "array",
                    minItems: 1,
                    items: {
                      type: "object",
                      required: ["type"],
                      properties: {
                        type: { enum: ["predicate", "choice", "score"] },
                        name: { type: "string" },
                        instructions: { type: "string" },
                        choices: { type: "array" },
                        levels: { type: "array" }
                      }
                    }
                  }
                }
              }
            }
          }
        },
        responses: {
          "200": { description: "Ordered answers and token usage" },
          "400": { description: "Unsupported question or input" }
        }
      }
    }
    doc.paths["/v1/responses"] = {
      post: {
        tags: ["Inference"],
        operationId: "createResponse",
        summary: "Generate a stateless text response or function call",
        description:
          "Requires inference:chat. Supports text input, function calls and results, and streaming. Supply the complete history. Storage, hosted tools and previous_response_id are unsupported.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["model", "input"],
                additionalProperties: false,
                properties: {
                  model: { type: "string" },
                  input: { oneOf: [{ type: "string" }, { type: "array", items: { type: "object" } }] },
                  instructions: { type: "string" },
                  stream: { type: "boolean" },
                  store: { const: false },
                  max_output_tokens: { type: "integer", minimum: 1 },
                  temperature: { type: "number" },
                  top_p: { type: "number" },
                  tools: {
                    type: "array",
                    items: { type: "object", properties: { type: { enum: ["function", "namespace"] } } }
                  },
                  reasoning: {
                    type: "object",
                    additionalProperties: false,
                    properties: { effort: { const: "none" }, summary: { enum: ["none", "auto"] } }
                  },
                  include: {
                    type: "array",
                    items: { const: "reasoning.encrypted_content" },
                    description: "Accepted for compatibility. No encrypted reasoning is returned."
                  },
                  prompt_cache_key: { type: "string", description: "Accepted and ignored." },
                  client_metadata: { type: "object", description: "Discarded before inference." },
                  tool_choice: {},
                  parallel_tool_calls: { type: "boolean" },
                  text: { type: "object" }
                }
              }
            }
          }
        },
        responses: {
          "200": {
            description: "Response object or named server-sent events",
            content: {
              "application/json": { schema: { type: "object" } },
              "text/event-stream": { schema: { type: "string" } }
            }
          },
          "400": { description: "Invalid or unsupported input" },
          "401": { description: "Authentication required" },
          "403": { description: "Chat permission required" }
        }
      }
    }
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
