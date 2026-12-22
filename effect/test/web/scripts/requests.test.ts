// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A request the page makes by itself must never count as the person's: a successful poll would
 * otherwise clear the notice that something the person did failed. Every template's triggers are
 * scanned, and a trigger word nobody has classified fails until someone decides which kind it is.
 */
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { script, TEMPLATES } from "./support.ts"

const { background } = await script("requests")

const BACKGROUND_WORDS = ["every", "load", "revealed", "intersect"]
const PERSON_WORDS = ["click", "submit", "change", "input", "keyup", "keydown", "search"]
// Modifiers and their values say when or from where, not who.
const MODIFIERS = /^(changed|once|consume|queue:\S+|delay:\S+|throttle:\S+|from:\S+|target:\S+|\d+(ms|s))$/

const found = readdirSync(TEMPLATES)
  .filter((file) => file.endsWith(".html"))
  .flatMap((file) =>
    [...readFileSync(join(TEMPLATES, file), "utf8").matchAll(/<([a-z][a-z0-9-]*)\b([^>]*?)>/g)].flatMap((m) => {
      const trigger = /\bhx-trigger="([^"]*)"/.exec(m[2]!)?.[1] ?? null
      const poll = /\bdata-poll\b/.test(m[2]!)
      return trigger !== null || poll ? [{ file, tag: m[1]!, trigger, poll }] : []
    })
  )

const element = (trigger: string | null, poll = false) => ({
  getAttribute: (name: string) => (name === "hx-trigger" ? trigger : null),
  hasAttribute: (name: string) => name === "data-poll" && poll
})
const words = (trigger: string | null) =>
  (trigger ?? "")
    .replace(/\{\{[^}]*\}\}/g, " ")
    .split(/[\s,[\]]+/)
    .filter((word) => word !== "" && !word.includes("="))
const byItself = (f: (typeof found)[number]) => f.poll || words(f.trigger).some((w) => BACKGROUND_WORDS.includes(w))

describe("which requests a page makes by itself", () => {
  test("the templates have polling elements to check", () => {
    expect(found.filter(byItself).length).toBeGreaterThan(3)
  })

  test("every trigger word is classified", () => {
    const known = [...BACKGROUND_WORDS, ...PERSON_WORDS]
    const unknown = found.flatMap((f) =>
      words(f.trigger)
        .filter((w) => !known.includes(w) && !MODIFIERS.test(w))
        .map((w) => `${f.file}: "${w}" in "${f.trigger}"`)
    )
    expect(unknown).toEqual([])
  })

  test("the script agrees with the templates", () => {
    const wrong = found
      .filter((f) => background(element(f.trigger, f.poll)) !== byItself(f))
      .map((f) => `${f.file} <${f.tag}> "${f.trigger}"`)
    expect(wrong).toEqual([])
  })

  test.each([
    ["every 2s", true],
    ["load delay:1s", true],
    ["change, every 5s", true],
    ["revealed", true],
    ["input changed delay:250ms from:#model-q, submit", false],
    ["click", false],
    [null, false]
  ])("a trigger of %j", (trigger, expected) => {
    expect(background(element(trigger))).toBe(expected)
  })

  test("a polling element counts, and no element does not", () => {
    expect(background(element(null, true))).toBe(true)
    expect(background(null)).toBe(false)
  })
})
