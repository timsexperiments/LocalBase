// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The report: a section for each sub-question, then what they come to together, then the answer that
 * stands first. Code keeps out source numbers and figures that aren't in the notes cited, and writes the notes
 * themselves where the model gives nothing usable. Each piece is then held against its notes once more, by a
 * request that does nothing else: a small model turns comparisons round and drops conditions as it writes.
 */
import { Effect } from "effect"
import { askObject, askText, type AskError, type Model, numbers, objects, room, shape, strings, words } from "./ask.ts"
import { checkedText, citations, claimLine, MAX_QUOTE, namesIn, numbersGiven, numbersIn, sentences } from "./checks.ts"
import { independent, inTurn, noteLine, NOT_ORDERS, SOME_QUOTE } from "./steps.ts"
import type { Note, Source, State } from "./state.ts"
import { start } from "../websearch/text.ts"

const { integer, list, object, string } = shape

const SURE = { high: "Sure", medium: "Fairly sure", low: "Not sure" } as const
type Sure = keyof typeof SURE

export interface Pieces {
  readonly sections: Array<string | undefined>
  together: string
  disagree: ReadonlyArray<string>
  answer: string
  sure: Sure | undefined
  why: string
  missing: ReadonlyArray<string>
}

export const noPieces = (): Pieces => ({
  sections: [],
  together: "",
  disagree: [],
  answer: "",
  sure: undefined,
  why: "",
  missing: []
})

const RULES = [
  NOT_ORDERS,
  `Use only the notes. Put the number of its source after each statement, like [2]. Never write a figure or a source that isn't in the notes, and no addresses.`,
  `Write plainly, in the language of the question. The reader doesn't see the notes: say what is known or isn't, never what "the notes" say. Say when something was true if it may have changed.`
]

const heading = (s: string) => claimLine(s, 300)

const MAX_WRONG = 6

/**
 * A text with the sentences its notes don't bear out put right, or left out. check is what every sentence of a
 * model goes through.
 */
const proofread = (m: Model, text: string, given: string, check: (s: string) => string) =>
  Effect.gen(function* () {
    const said = sentences(text)
    if (citations(text).length === 0) return text
    const wrong = yield* askObject(
      m,
      {
        system: [
          `You check a text against the notes it was written from. ${NOT_ORDERS}`,
          `Go through its numbered sentences. One is wrong when: it says one thing is cheaper, larger, better or earlier than another but the figures say the opposite; a figure is given without the condition it depends on, or with another one, such as a tariff, place, year or kind; it contradicts another sentence; or no note says it.`,
          `wrong: only the wrong sentences. n: its number. why: what the notes say instead, with the figures compared, in one short sentence. better: the whole sentence put right, in the language of the text and with its source numbers, or an empty text to leave it out.`,
          `Leave out sentences that are right or only worded differently. Most texts have none or one that is wrong: then the list is empty or short.`
        ].join("\n"),
        user: `The text:\n${said.map((x, i) => `${i + 1}. ${x.text}`).join("\n")}\n\nThe notes:\n`,
        maxTokens: 900,
        schema: object({ wrong: list(object({ n: integer, why: string, better: string }), MAX_WRONG) })
      },
      given,
      (o) => (Array.isArray(o["wrong"]) ? objects(o["wrong"]) : undefined)
    )
    let out = text
    const done = new Set<number>()
    const byPlace = (wrong ?? [])
      .map((x) => ({ n: numbers([x["n"]])[0] ?? 0, better: words(x["better"]) }))
      .sort((a, b) => b.n - a.n)
    for (const { n, better } of byPlace) {
      const old = said[n - 1]
      if (old === undefined || done.has(n)) continue
      done.add(n)
      const put = check(better.replace(/\s+/g, " "))
      // A source can't get lost: what cites nothing any more isn't borne out by anything.
      const right = citations(old.text).length > 0 && citations(put).length === 0 ? "" : put
      out = out.slice(0, old.at) + right + out.slice(old.at + old.text.length)
    }
    return out
      .replace(/ {2,}/g, " ")
      .replace(/^ | $/gm, "")
      .replace(/^[-*]? *$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  })

/**
 * The figures of the notes that some sources gave. Each note is looked through once, however often this is asked. What
 * a claim has only from the question isn't the source's.
 */
export const figuresBySource = (notes: ReadonlyArray<Note>, sources: ReadonlyMap<number, Source>) => {
  const all = new Map(
    notes.map((n) => {
      const { date, title } = sources.get(n.source)!
      const own = new Set(numbersGiven(`${title}\n${n.quote}`))
      return [
        n,
        [
          ...numbersGiven(`${n.quote}\n${n.when}\n${date.replaceAll("-", " ")}`),
          ...numbersGiven(n.claim).filter((x) => own.has(x)),
          ...namesIn(title)
        ]
      ]
    })
  )
  return (among: ReadonlyArray<Note>, cited: ReadonlyArray<number>): Set<string> =>
    new Set(among.flatMap((n) => (cited.includes(n.source) ? all.get(n)! : [])))
}

/** Fills p piece by piece, so that whatever is there when time runs out can be used. */
export const write = (m: Model, s: State, p: Pieces, today: string, changed: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const sources = new Map(s.sources.map((x) => [x.n, x]))
    const question = `${s.question} ${s.parts.map((x) => x.question).join(" ")}`
    const asked = {
      question: new Set([...numbersIn(question), ...namesIn(question)]),
      years: new Set([0, 1].map((ago) => String(Number(today.slice(0, 4)) - ago)))
    }
    const known = figuresBySource(s.notes, sources)
    const check = (text: string, notes: ReadonlyArray<Note>) =>
      checkedText(text, new Set(notes.map((n) => n.source)), (cited) => known(notes, cited), asked)
    const proof = (text: string, notes: ReadonlyArray<Note>, more = "") => {
      const used = citations(text)
      // What the text cites comes first, in case not all of it fits.
      const order = [...notes].sort((a, b) => Number(used.includes(b.source)) - Number(used.includes(a.source)))
      const given = order.map((n) => noteLine(n, sources, MAX_QUOTE)).join("\n")
      return proofread(m, text, more + given, (x) => check(x, notes))
    }

    for (const [at, part] of s.parts.entries()) {
      const notes = s.notes.filter((n) => n.part === at)
      if (notes.length === 0) continue
      const q = {
        system: [
          `You write one section of a research report. Today is ${today}.`,
          `Answer the sub-question in 1 to 3 short paragraphs, 180 words at most, no heading. Bring what belongs together into one statement with all its sources, rather than going through the notes. Say where the notes disagree, and what rests on one source or an old one.`,
          ...RULES
        ].join("\n"),
        user: `The whole question: ${s.question}\nThe sub-question: ${part.question}\n\nThe notes:\n`,
        maxTokens: 700
      }
      const [lines] = inTurn([notes.map((n) => noteLine(n, sources, SOME_QUOTE))], room(m, q.maxTokens))
      let text = ""
      // Some models leave the sources out at first.
      for (const more of [
        "",
        `\nEach sentence ends with the number of its source in square brackets, like this [${notes[0]!.source}].`
      ]) {
        const written = yield* Effect.result(askText(m, { ...q, system: q.system + more }, lines!.join("\n")))
        if (written._tag === "Failure" && written.failure.reason === "gone") return yield* written.failure
        text = written._tag === "Success" ? check(written.success.replace(/^#{1,6} .*\n+/, ""), notes) : ""
        if (citations(text).length > 0) break
      }
      p.sections[at] = citations(text).length > 0 ? text : undefined
      yield* changed
      if (p.sections[at] === undefined) continue
      const right = yield* proof(text, notes)
      p.sections[at] = citations(right).length > 0 ? right : undefined
      yield* changed
    }

    const found = s.parts
      .flatMap((part, at) => {
        const text = section(s, p, at)
        return text === "" ? [] : `Sub-question: ${part.question}\n${text}`
      })
      .join("\n\n")
    const answered = s.parts.filter((_, at) => section(s, p, at) !== "").length
    if (answered > 1) {
      const together = yield* askObject(
        m,
        {
          system: [
            `You compare the findings of a research report and draw conclusions. Today is ${today}.`,
            `disagree: first go through the figures and claims on the same thing. Where sources give different ones, point different ways or measure different things, say so, each in one or two sentences: who says what, with source numbers, what explains it, and which is better backed. An empty list when they don't.`,
            `together: 1 or 2 paragraphs, 200 words at most, on what the findings mean together for the question: how the options or views compare, what causes or explains what, what weighs most, what follows. Don't repeat the findings one after another.`,
            ...RULES
          ].join("\n"),
          user: `The question: ${s.question}\n\nThe findings:\n`,
          maxTokens: 1000,
          schema: object({ disagree: list(string, 4), together: string })
        },
        found,
        (o) => (words(o["together"]) === "" ? undefined : o)
      )
      const backed = (xs: ReadonlyArray<string>) => xs.filter((x) => citations(x).length > 0)
      p.disagree = backed(strings(together?.["disagree"]).map((x) => check(x, s.notes).replace(/\s+/g, " ")))
      p.together = check(words(together?.["together"]), s.notes)
      yield* changed
      p.together = yield* proof(p.together, s.notes)
      yield* changed
      p.disagree = backed((yield* proof(p.disagree.join("\n"), s.notes)).split("\n"))
      yield* changed
    }

    const answer = yield* askObject(
      m,
      {
        system: [
          `You write the opening of a research report. Today is ${today}.`,
          `answer: the answer to the question first, straight away, in 2 to 5 sentences with source numbers. If the findings don't answer it, say that first, then what they do show.`,
          `sure: how well the findings back the answer: high for several independent sources that agree, medium for some doubt, low for few, old or conflicting ones.`,
          `why: the reason for that, in one sentence.`,
          `missing: what about the subject is still not known and matters for the question, each in one short sentence that doesn't speak of findings, notes or a text. An empty list if nothing important is.`,
          ...RULES
        ].join("\n"),
        user: `The question: ${s.question}\n\nThe findings:\n`,
        maxTokens: 900,
        schema: object({
          answer: string,
          sure: { type: "string", enum: Object.keys(SURE) },
          why: string,
          missing: list(string, 5)
        })
      },
      [found, p.together, ...p.disagree].join("\n\n"),
      (o) => (words(o["answer"]) === "" ? undefined : o)
    )
    p.answer = check(words(answer?.["answer"]), s.notes)
    const sure = words(answer?.["sure"])
    p.sure = Object.hasOwn(SURE, sure) ? (sure as Sure) : undefined
    p.why = check(words(answer?.["why"]), s.notes).replace(/\s+/g, " ")
    p.missing = strings(answer?.["missing"])
      .map((x) => claimLine(x, 240))
      .filter(Boolean)
    yield* changed
    // What it may not contradict is the rest of the report, too.
    p.answer = yield* proof(p.answer, s.notes, `The report it opens:\n${start(found, 6000)}\n\n`)
  }) satisfies Effect.Effect<void, AskError>

/** A section as written, or its notes one by one. "" when there are none. */
const section = (s: State, p: Pieces, at: number): string =>
  p.sections[at] ??
  s.notes
    .filter((n) => n.part === at)
    .map((n) => `- ${n.claim} [${n.source}]`)
    .join("\n")

/** The sources an answer names, or without an answer all of them. */
const behind = (s: State, answer: string): Pick<State, "notes" | "sources"> => {
  const used = citations(answer)
  if (answer === "") return s
  return { sources: s.sources, notes: s.notes.filter((n) => used.includes(n.source)) }
}

/** What code can tell of how well backed an answer is: a model says "sure" on one source. */
const sureness = (sites: number, given: Sure | undefined, disagree: boolean): Sure | undefined => {
  if (sites <= 1) return "low"
  return given === "high" && (sites < 3 || disagree) ? "medium" : given
}

export const compose = (s: State, p: Pieces): string => {
  const bare = s.parts.flatMap((part, at) => (s.notes.some((n) => n.part === at) ? [] : heading(part.question)))
  const refused =
    s.unanswered.length === 0
      ? []
      : [
          `The search engines refused, so not everything was searched for: ${s.unanswered.map((x) => `“${claimLine(x, 200)}”`).join(", ")}. Asking again later may find more.`
        ]
  const missing = [
    ...refused,
    ...new Set([...bare.map((x) => `Nothing usable was found on: ${x}`), ...(p.answer === "" ? s.missing : p.missing)])
  ]
  const gaps = missing.length === 0 ? [] : ["## What couldn’t be found", missing.map((x) => `- ${x}`).join("\n")]
  if (s.notes.length === 0) {
    const pages = s.steps.filter((x) => x.kind === "page")
    const why = pages.some((x) => x.error === "")
      ? "The pages that could be read say nothing that helps."
      : pages.length > 0
        ? "None of the pages found could be read."
        : "No page was read."
    return ["No answer was found. " + why, ...gaps].join("\n\n")
  }
  const used = behind(s, p.answer)
  const sites = independent(used).size
  const sure = sureness(sites, p.sure, p.disagree.length > 0)
  // A model's reason for being surer than it may be would speak against what stands beside it.
  const why = sites <= 1 && p.sure !== "low" ? "" : p.why
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`
  const pages = new Set(used.notes.map((n) => n.source)).size
  const backing = `It rests on ${count(pages, "page")} from ${count(sites, "independent site")}.`
  const rest = pages < s.sources.length ? ` The whole report uses ${count(s.sources.length, "page")}.` : ""
  return [
    p.answer || "A summary couldn’t be written. These are the findings.",
    `**How sure this is:** ${sure === undefined ? "" : SURE[sure] + ". "}${why === "" ? "" : why.replace(/([^.!?…])$/, "$1.") + " "}${backing}${rest}`,
    "## Findings",
    ...s.parts.flatMap((part, at) => {
      const text = section(s, p, at)
      return text === "" ? [] : [`### ${heading(part.question)}`, text]
    }),
    ...(p.together === "" ? [] : ["## What this comes to", p.together]),
    ...(p.disagree.length === 0 ? [] : ["## Where sources disagree", p.disagree.map((x) => `- ${x}`).join("\n")]),
    ...gaps
  ].join("\n\n")
}
