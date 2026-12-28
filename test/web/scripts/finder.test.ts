// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { script } from "./support.ts"

const { matching } = await script("finder")

describe("Find", () => {
  const items = [
    { label: "Soup for six", words: "How long does barley take?" },
    { label: "Barley soup", words: "" },
    { label: "Trip", words: "Pack the Soup" },
    { label: "Models", words: "" }
  ]
  const found = (query: string, limit = 9) => matching(items, query, limit).map(({ label }: { label: string }) => label)

  test("puts a name that starts with the words first, then other names, then texts", () => {
    expect(found("soup")).toEqual(["Soup for six", "Barley soup", "Trip"])
  })

  test("needs every word, in any order and case", () => {
    expect(found("SOUP barley")).toEqual(["Barley soup", "Soup for six"])
    expect(found("soup nothing")).toEqual([])
  })

  test("lists everything for no words, up to the limit", () => {
    expect(found(" ", 2)).toEqual(["Soup for six", "Barley soup"])
  })
})
