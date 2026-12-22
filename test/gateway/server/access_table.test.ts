// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the route table says about who may call a route is what the gateway does. */
import { describe, expect, test } from "bun:test"
import { routeSpecs, type RouteSpec } from "../../../src/gateway/table.ts"
import { newGateway } from "../gatewaytest.ts"
import { patternPath } from "./matrix.ts"

/** Each method a row guards, with the permission it says that method needs. */
const guarded = (rt: RouteSpec): ReadonlyArray<readonly [string, string]> => {
  const { access } = rt
  if (typeof access !== "object") return []
  if ("checks" in access) return Object.entries(access.checks)
  return (rt.methods ?? ["GET"])
    .filter((m) => m !== "HEAD")
    .map((m) => [m, typeof access.require === "string" ? access.require : access.require(m, patternPath(rt.pattern))])
}

const pathOf = (pattern: string) =>
  pattern === "/"
    ? "/no-such-route"
    : pattern === "/_localbase/voices/"
      ? "/_localbase/voices/voice-000000000000"
      : patternPath(pattern)

test("every row that isn't public or for the instance token names a permission", () => {
  for (const rt of routeSpecs(false)) {
    if (typeof rt.access === "object") expect([rt.pattern, guarded(rt).length > 0]).toEqual([rt.pattern, true])
  }
})

describe("the gateway enforces the table", async () => {
  const g = await newGateway({ whole: true })
  const none = await g.key()
  const cases = routeSpecs(false).flatMap((rt) =>
    guarded(rt).map(([method, permission]) => [method, pathOf(rt.pattern), permission] as const)
  )
  const status = async (method: string, path: string, token?: string) => {
    const res = await g.fetch(path, { method, ...(token === undefined ? {} : { token }) })
    await res.arrayBuffer()
    return res.status
  }

  test.each(cases)("%s %s needs %s", async (method, path, permission) => {
    expect(await status(method, path)).toBe(401)
    if (permission === "signed-in") {
      expect([401, 403]).not.toContain(await status(method, path, none))
      return
    }
    expect(await status(method, path, none)).toBe(403)
    expect([401, 403]).not.toContain(await status(method, path, await g.key(permission)))
  })
})
