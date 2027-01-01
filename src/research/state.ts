// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a research holds while it goes and after: never the text of a page. */
import { Schema } from "effect"
import { flag, text, texts, whole } from "../shared/schema.ts"

export const STATUSES = ["planning", "planned", "looking", "writing", "done", "stopped", "failed"] as const

const Part = Schema.Struct({
  question: Schema.String,
  searches: texts,
  /** What kind of engines its searches ask besides the general ones: news, science or "". */
  where: text
})
export type Part = typeof Part.Type

const Source = Schema.Struct({
  /** What a report cites it by. */
  n: Schema.Int,
  url: Schema.String,
  title: Schema.String,
  /** As the page gives it, YYYY-MM-DD or "". */
  date: text,
  /** The source whose text this one repeats, or 0. */
  copyOf: whole
})
export type Source = typeof Source.Type

const Note = Schema.Struct({
  /** Which sub-question it is about: a place in the plan. */
  part: Schema.Int,
  source: Schema.Int,
  claim: Schema.String,
  /** The page's own words. */
  quote: Schema.String,
  /** When what it says was true, in the page's words, or "". */
  when: text
})
export type Note = typeof Note.Type

const Step = Schema.Struct({
  kind: Schema.Literals(["search", "page"]),
  /** The words searched for, or a page's title. */
  text: Schema.String,
  url: text,
  /** Results found, or notes taken. */
  count: whole,
  /** Why it brought nothing, or "". */
  error: text
})
export type Step = typeof Step.Type

export const Record = Schema.Struct({
  id: Schema.String,
  owner: Schema.String,
  model: Schema.String,
  /** The number its first source gets. */
  from: Schema.Int,
  question: Schema.String,
  status: Schema.Literals(STATUSES),
  createdAt: Schema.Number,
  /** When the person started it, or 0. */
  startedAt: Schema.Number,
  endedAt: Schema.Number,
  level: whole,
  /** What it does while it looks. */
  doing: text,
  parts: Schema.Array(Part),
  steps: Schema.Array(Step),
  sources: Schema.Array(Source),
  notes: Schema.Array(Note),
  /** What was still missing when the search ended. */
  missing: texts,
  /** Searches the search service has refused so far, and those given up because of it. */
  unanswered: texts,
  report: text,
  error: text,
  /** The gateway stopped while it went. */
  interrupted: flag,
  /** A chat has the report and has kept it. */
  delivered: flag
})
export type Record = typeof Record.Type

type Mutable<T> = { -readonly [K in keyof T]: T[K] extends ReadonlyArray<infer U> ? Array<U> : T[K] }
export type State = Mutable<Record>

export const isOver = (s: Pick<Record, "status">) => ["done", "stopped", "failed"].includes(s.status)
