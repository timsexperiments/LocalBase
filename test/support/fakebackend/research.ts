// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a model answers while a research goes, told by how the request's instructions begin. It plans two
 * sub-questions, picks the first pages, notes a page's first long sentence, looks once more for a question that
 * holds "deeper", and cites every source it is given. "fake:pause <ms>" in a question slows each reading of a page and each look for what is missing.
 */
import { stringify } from "./wire.ts"

const plan = (user: string) => {
  const question = user.slice(user.lastIndexOf("The question:\n") + 14).trim()
  return {
    question,
    parts: [
      { question: `What is known: ${question}`, searches: ["known things"] },
      { question: `What speaks against it: ${question}`, searches: ["other side"] }
    ]
  }
}

const notes = (user: string) => {
  const page = user.slice(user.indexOf("\nThe page: ") + 1)
  const quote = /^[^\n#]{25,}/m.exec(page.slice(page.indexOf("\n")))?.[0].slice(0, 120) ?? ""
  return { notes: quote === "" ? [] : [{ claim: `It says: ${quote}`, quote, when: "" }], links: [1] }
}

const next = (user: string) =>
  user.includes("deeper") && !user.includes("- second look")
    ? { missing: ["More on it."], searches: [{ part: 1, words: "second look" }], enough: false }
    : { missing: [], searches: [], enough: true }

const cited = (user: string) => [...new Set(user.match(/\[\d+\]/g) ?? [])].join("")

const JOBS: ReadonlyArray<readonly [string, (user: string) => unknown]> = [
  ["You plan research", plan],
  ["You choose which web pages", () => ({ pages: [1, 2, 3] })],
  ["You take notes", notes],
  ["You lead research", next],
  ["You write one section", (user) => `The sources agree on this ${cited(user)}.`],
  ["You compare the findings", (user) => ({ together: `Together they say one thing ${cited(user)}.`, disagree: [] })],
  [
    "You write the opening",
    (user) => ({
      answer: `Yes, as far as is known ${cited(user)}.`,
      sure: "high",
      why: "They agree.",
      missing: ["The cost."]
    })
  ],
  ["You check a text", () => ({ wrong: [] })]
]

/** The answer of a research's request and how long it takes, or undefined for any other request. */
export const researchAnswer = (
  system: string,
  user: string
): { readonly text: string; readonly ms: number } | undefined => {
  const job = JOBS.find(([start]) => system.startsWith(start))
  if (job === undefined) return undefined
  const said = job[1](user)
  const slow = job[0] === "You take notes" || job[0] === "You lead research"
  const ms = slow ? Number(/fake:pause (\d+)/.exec(user)?.[1] ?? 0) : 0
  return { text: typeof said === "string" ? said : stringify(said).trim(), ms }
}
