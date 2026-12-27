// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The served OpenAPI document agrees with the routes, their permissions and the error codes the source sends. */
import { beforeAll, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { routeSpecs } from "../../../src/gateway/table.ts"
import { Version } from "../../../src/version/version.ts"
import { REPO } from "../../fixture.ts"
import { type Gateway, newGateway } from "../gatewaytest.ts"
import { isSignInPath } from "./matrix.ts"

interface Document {
  readonly openapi: string
  readonly info: { readonly version: string }
  readonly paths: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>>
  readonly components: {
    readonly schemas: { readonly ErrorCode: { readonly enum: ReadonlyArray<string> } }
    readonly responses: unknown
  }
}

let g: Gateway
let doc: Document
beforeAll(async () => {
  g = await newGateway()
  doc = (await g.send("GET", "/openapi.json")).json
})

const concrete = (path: string) =>
  path.replace(/\{([^}]+)\}/g, (_m, name: string) => {
    const ids: Record<string, string> = {
      voice_id: "voice-0123456789ab",
      run_id: "run_missing",
      job_id: "00000000-0000-0000-0000-000000000000"
    }
    return ids[name] ?? "no-such-model"
  })
const routeOf = (path: string) => {
  const m = g.server.mux.match(concrete(path), "", "GET")
  return m._tag === "route" ? m.pattern : "/"
}

test("it is served to anyone, cached by its content", async () => {
  const r = await g.fetch("/openapi.json")
  expect(r.headers.get("content-type")).toBe("application/json; charset=utf-8")
  const etag = r.headers.get("etag") ?? ""
  expect(etag).toMatch(/^".{6,}"$/)
  expect([doc.info.version, doc.openapi.startsWith("3.1.")]).toEqual([Version, true])
  const cached = await g.fetch("/openapi.json", { headers: { "If-None-Match": etag } })
  expect([cached.status, await cached.text()]).toEqual([304, ""])
  expect((await g.fetch("/openapi.json", { method: "HEAD" })).headers.get("etag")).toBe(etag)
  expect((await g.send("GET", "/openapi.yaml")).status).toBe(401)
})

test("every documented path has a route, and every route is documented unless it isn't part of the API", () => {
  const notTheAPI = (p: string) =>
    p === "/" || p === "/metrics" || isSignInPath(p) || /^\/(app|oidc|magic-link)\//.test(p)
  const forThisMachine = routeSpecs(false).filter((r) => r.access === "instance-token")
  const documented = new Map(Object.keys(doc.paths).map((p) => [routeOf(p), p]))
  expect(documented.get("/")).toBeUndefined()
  const missing = g.server.routes.filter(
    (p) => !documented.has(p) && !notTheAPI(p) && !forThisMachine.some((r) => r.pattern === p)
  )
  expect(missing).toEqual([])
})

test("each operation has its own id, and states its stability and the permission its route checks", () => {
  const specs = new Map(routeSpecs(true).map((r) => [r.pattern, r]))
  const problems: Array<string> = []
  const ids: Array<unknown> = []
  for (const [path, item] of Object.entries(doc.paths)) {
    const access = specs.get(routeOf(path))?.access
    for (const [method, operation] of Object.entries(item)) {
      if (method === "parameters") continue
      ids.push(operation["operationId"])
      if (access === "public") continue
      const where = `${method.toUpperCase()} ${path}`
      const stated = operation["x-localbase-permission"]
      if (operation["x-localbase-stability"] === undefined) problems.push(`${where} states no stability`)
      if (stated === undefined) problems.push(`${where} states no permission`)
      if (typeof access !== "object" || !("require" in access)) continue
      const { require } = access
      const needed = typeof require === "string" ? require : require(method.toUpperCase(), concrete(path))
      if (needed !== "signed-in" && stated !== needed) problems.push(`${where} says ${stated}, and needs ${needed}`)
    }
  }
  expect(problems).toEqual([])
  expect(ids).toEqual([...new Set(ids)])
})

describe("an error code is an API, since clients branch on it", () => {
  const SRC = join(REPO, "src")
  /** Sources whose codes no request gets back: the command line's, a bundle's, and what pages read. */
  const ELSEWHERE = /^(main\.ts|(cli|diagnostics|web)\/)/
  /** Codes the scan finds that no request gets back: the video client's own, the log's, and a type name. */
  const NOT_SENT = [
    "backend_media_too_large",
    "backend_request_failed",
    "backend_response_invalid",
    "backend_response_too_large",
    "invalid_base_url",
    "invalid_job_id",
    "client_closed_request",
    "string"
  ]
  /** Said beside a status in the docs, and not a code of this gateway. */
  const NOT_A_CODE = ["gateway_error", "in_flight", "invalid_request_error", "server_error", "memory_pressure"]

  const sources = () =>
    (fs.readdirSync(SRC, { recursive: true, encoding: "utf8" }) as Array<string>)
      .filter((f) => f.endsWith(".ts") && !ELSEWHERE.test(f))
      .map((f) => fs.readFileSync(join(SRC, f), "utf8"))
  const found = (texts: ReadonlyArray<string>, pattern: RegExp) =>
    new Set(texts.flatMap((t) => [...t.matchAll(pattern)].map((m) => m.slice(1).find((x) => x !== undefined) ?? "")))
  const listed = () => doc.components.schemas.ErrorCode.enum

  test("the document lists every code the source sends, and nothing it doesn't", () => {
    const handedOver =
      /\b(?:code|errorCode)\??: *"([a-z][a-z0-9_]*)"|"code": *"([a-z][a-z0-9_]*)"|(?<!typeof [\w.]*)\b[\w.]*[cC]ode [!=]== *"([a-z][a-z0-9_]*)"|\brefused\(\s*[\w.]+,\s*"([a-z][a-z0-9_]*)"/g
    const texts = sources()
    const sent = [...found(texts, handedOver)]
    expect(sent.length).toBeGreaterThanOrEqual(50)
    expect(sent.filter((code) => !listed().includes(code)).sort()).toEqual([...NOT_SENT].sort())
    const literals = found(texts, /["'`]([a-z][a-z0-9]*(?:_[a-z0-9]+)*)["'`]/g)
    expect(listed().filter((code) => !literals.has(code))).toEqual([])
  })

  test("a code the docs or a route's own words name is listed", () => {
    const docs = join(REPO, "docs")
    const pages = fs.readdirSync(docs).filter((n) => n.endsWith(".md"))
    const besideAStatus = /\b[45][0-9][0-9]`?(?: with| and)? `?([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/g
    const inDocs = found(
      pages.map((n) => fs.readFileSync(join(docs, n), "utf8")),
      besideAStatus
    )
    const inWords: Array<string> = []
    const walk = (v: unknown, inResponse: boolean): void => {
      if (typeof v !== "object" || v === null) return
      for (const [k, inner] of Object.entries(v)) {
        if (k === "description" && typeof inner === "string" && inResponse) inWords.push(inner)
        walk(inner, inResponse || k === "responses")
      }
    }
    walk({ paths: doc.paths, responses: doc.components.responses }, false)
    const named = [...inDocs, ...found(inWords, /`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)]
    expect(named.length).toBeGreaterThan(20)
    expect(named.filter((code) => !listed().includes(code) && !NOT_A_CODE.includes(code))).toEqual([])
  })
})
