// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase/audit_test.go TestActorKindsAreOneVocabulary. Go walks the AST of cmd/localbase,
// internal/gateway/..., internal/auth and internal/audit; this reads the same packages' Effect source
// (src/cmd, src/gateway/..., src/auth, src/audit) for each spelling of an actor kind.
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"

const EFFECT = resolve(import.meta.dir, "../..")

/**
 * Every value actor_kind has in the audit log: a principal's kind, or `cli` for the command line and
 * `local` for whoever redeemed a local sign-in link, who has no session yet.
 */
const ALLOWED = ["anonymous", "api-key", "browser-session", "cli", "environment", "local"]

/**
 * The chat slice's Auth service (src/auth/auth.ts, the auth unit's) gives --no-auth requests a "host"
 * principal. Nothing provides that service any more (the gateway resolves its own principals, as Go's
 * does), so the kind never reaches the audit log; it is let through there alone.
 */
const UNUSED = new Map([["host", "src/auth/auth.ts"]])

const sources = (dir: string): Array<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []
  )

/** The source without comments, with each string's contents kept (offsets stay as they were). */
const withoutComments = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\/|(?<![:"'`\\])\/\/[^\n]*/g, (c) => c.replace(/[^\n]/g, " "))

/** The keys at the top level of the object literal whose braces are at open and close. */
const topKeys = (src: string, open: number, close: number): Set<string> => {
  const keys = new Set<string>()
  let depth = 0
  let start = open + 1
  const entry = (s: string) => {
    const m = /^\s*(?:\.\.\.)?["']?([A-Za-z_$][\w$-]*)["']?\s*(?::|,|$)/.exec(s)
    if (m?.[1] !== undefined) keys.add(m[1])
  }
  for (let i = open + 1; i < close; i++) {
    const ch = src[i]
    if (ch === "{" || ch === "[" || ch === "(") depth++
    else if (ch === "}" || ch === "]" || ch === ")") depth--
    else if (ch === "," && depth === 0) {
      entry(src.slice(start, i))
      start = i + 1
    }
  }
  entry(src.slice(start, close))
  return keys
}

/** The braces of the innermost object literal around at, or undefined. */
const enclosing = (src: string, at: number): readonly [number, number] | undefined => {
  let depth = 0
  let open = -1
  for (let i = at; i >= 0; i--) {
    if (src[i] === "}") depth++
    else if (src[i] === "{") {
      if (depth === 0) {
        open = i
        break
      }
      depth--
    }
  }
  if (open < 0) return undefined
  depth = 0
  for (let i = at; i < src.length; i++) {
    if (src[i] === "{") depth++
    else if (src[i] === "}") {
      if (depth === 0) return [open, i]
      depth--
    }
  }
  return undefined
}

/**
 * Each literal in a file's code that becomes an actor kind, with where: the value given an
 * `actor_kind` attribute, a variable named actor or actorKind, a Principal's kind (an object literal
 * with `permissions`), or an actor's (an object literal of kind and id alone).
 */
const actorKindSpellings = (name: string, text: string): Map<string, string> => {
  const src = withoutComments(text)
  const found = new Map<string, string>()
  const where = (at: number) => `${name}:${src.slice(0, at).split("\n").length}`
  const note = (value: string | undefined, at: number) => {
    if (value !== undefined && value !== "") found.set(value, where(at)) // "" is a variable's starting value
  }
  for (const m of src.matchAll(/["']?actor_kind["']?\s*[:,]\s*["'`]([^"'`]*)["'`]/g)) note(m[1], m.index)
  for (const m of src.matchAll(/\b(?:actor|actorKind)\s*(?::\s*[\w.]+\s*)?=\s*["'`]([^"'`]*)["'`]/g))
    note(m[1], m.index)
  for (const m of src.matchAll(/\bkind:\s*["'`]([^"'`]*)["'`]/g)) {
    const braces = enclosing(src, m.index)
    if (braces === undefined) continue
    const keys = topKeys(src, braces[0], braces[1])
    const actor = keys.size === 2 && keys.has("kind") && keys.has("id")
    if (keys.has("permissions") || actor) note(m[1], m.index)
  }
  return found
}

describe("audit_test.go", () => {
  test("TestActorKindsAreOneVocabulary", () => {
    const seen = new Set<string>()
    const files = ["src/cmd", "src/gateway", "src/auth", "src/audit"].flatMap((d) => sources(join(EFFECT, d)))
    expect(files.length).toBeGreaterThan(50)
    for (const f of files) {
      for (const [kind, at] of actorKindSpellings(relative(EFFECT, f), readFileSync(f, "utf8"))) {
        seen.add(kind)
        if (UNUSED.get(kind) === at.split(":")[0]) continue
        if (!ALLOWED.includes(kind)) expect(`${at}: actor kind ${JSON.stringify(kind)} is not allowed`).toBe("")
      }
    }
    for (const kind of ALLOWED) {
      if (!seen.has(kind)) expect(`ALLOWED has ${JSON.stringify(kind)}, and no code uses it`).toBe("")
    }

    // The search finds each way of spelling one, or this test says nothing.
    const planted = `
const f = () => {
  Effect.annotateLogs({ event: "x", actor_kind: "planted-one" })
  log("event", "x", "actor_kind", "planted-two")
  let actorKind = "planted-three"
  const p: Principal = { kind: "planted-four", id: "", name: "", permissions: [] }
  return { kind: "planted-five", id: p.id }
}
// actor_kind: "a-comment"
const owner = { kind: "not-an-actor", id: "", ok: true }
`
    const got = actorKindSpellings("planted.ts", planted)
    for (const kind of ["planted-one", "planted-two", "planted-three", "planted-four", "planted-five"]) {
      expect([kind, got.has(kind)]).toEqual([kind, true])
    }
    expect(got.has("a-comment")).toBe(false)
    expect(got.has("not-an-actor")).toBe(false)
  })
})
