// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Research: plan, then search, read and look for gaps level by level, then a report. It holds no HTTP and
 * keeps nothing: it is given a model, a search and a reader, and works on a state that others may look at.
 */
import { Clock, Effect, Semaphore } from "effect"
import type { WebSearchError } from "../websearch/errors.ts"
import type { LinkedPage } from "../websearch/page.ts"
import type { Found } from "../websearch/searxng.ts"
import { plainLine } from "../websearch/text.ts"
import { AskError, type Model } from "./ask.ts"
import { plain } from "./checks.ts"
import type { Limits } from "./limits.ts"
import { compose, noPieces, write } from "./report.ts"
import { fingerprint, pageKey, repeats, siteOf } from "./sites.ts"
import type { Source, State } from "./state.ts"
import { type Candidate, next, pick, plan, takeNotes } from "./steps.ts"

export interface World {
  readonly model: Model
  readonly search: (words: string) => Effect.Effect<ReadonlyArray<Found>, WebSearchError>
  readonly read: (address: string) => Effect.Effect<LinkedPage, WebSearchError>
  readonly limits: Limits
  /** Said after each change of the state. */
  readonly changed: Effect.Effect<void>
}

const today = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString().slice(0, 10))

/** Fills in the plan. chat is what of the chat the question may refer to. */
export const makePlan = (s: State, chat: string, w: World) =>
  Effect.gen(function* () {
    const made = yield* plan(w.model, s.question, chat, yield* today, w.limits.parts)
    s.question = made.question
    s.parts = made.parts.map((p) => p)
  })

/** How many candidates of a sub-question a level looks at. */
const OFFERED = 14
/** Failed searches in a row after which the search service is left alone. */
const MANY_FAILED = 3
const SITE_PER_LEVEL = 2

/** Searches and reads until nothing important is missing, a level brings nothing new, or a limit is met. */
const look = (s: State, w: World) =>
  Effect.gen(function* () {
    const { limits, model } = w
    const date = yield* today
    const asking = Semaphore.makeUnsafe(1)
    const searched = new Set<string>()
    const seen = new Map<string, Candidate>()
    const readKeys = new Set<string>()
    const prints = new Map<number, ReadonlySet<bigint>>()
    const perSite = new Map<string, number>()
    let fresh: Array<Candidate> = []
    let failed = 0
    let pages = 0
    let tried = 0

    const offer = (part: number, steps: number, found: { url: string; title: string; snippet: string }) => {
      const key = pageKey(found.url)
      const known = seen.get(key)
      if (known !== undefined) {
        if (!known.parts.includes(part)) known.parts.push(part)
        return
      }
      const candidate: Candidate = { ...found, parts: [part], steps }
      seen.set(key, candidate)
      fresh.push(candidate)
    }

    const doing = (what: string) => {
      s.doing = what
      return w.changed
    }

    const searchFor = (part: number, words: string) =>
      Effect.gen(function* () {
        const found = yield* Effect.result(w.search(words))
        const ok = found._tag === "Success"
        failed = ok ? 0 : failed + 1
        if (ok) for (const f of found.success) offer(part, 0, f)
        s.steps.push({
          kind: "search",
          text: words,
          url: "",
          count: ok ? found.success.length : 0,
          error: ok ? "" : found.failure.message
        })
        yield* w.changed
        return ok || found.failure.code !== "web_search_not_configured"
      })

    /** Reads one page for the sub-questions it turned up for. True when it could be read. */
    const readOne = (c: Candidate) =>
      Effect.gen(function* () {
        tried++
        const got = yield* Effect.result(w.read(c.url))
        const step = (count: number, error: string, title = c.title, url = c.url) => {
          s.steps.push({ kind: "page", text: plainLine(title, 200), url, count, error })
          return w.changed
        }
        if (got._tag === "Failure") {
          yield* step(0, got.failure.message)
          return false
        }
        const page = got.success
        const key = pageKey(page.url)
        if (key !== pageKey(c.url) && (readKeys.has(key) || seen.has(key))) {
          yield* step(0, "This is a page that was found already.")
          return false
        }
        readKeys.add(key)
        pages++
        const print = fingerprint(page.text)
        const read = plain(page.text)
        const title = page.title || c.title
        let source: Source | undefined
        let count = 0
        // One that turned up twice may answer two sub-questions. Each gets a request of its own.
        for (const part of c.parts.slice(0, 2)) {
          const { notes, links } = yield* asking.withPermit(takeNotes(model, s.parts[part]!, page, read))
          if (notes.length > 0 && source === undefined) {
            const n = s.from + s.sources.length
            const copied = [...prints].find(([, other]) => repeats(print, other))?.[0] ?? 0
            source = { n, url: page.url, title: plainLine(title, 200), date: page.date, copyOf: copied }
            s.sources.push(source)
            if (copied === 0) prints.set(n, print)
          }
          for (const note of notes) {
            if (s.notes.some((x) => x.source === source!.n && x.quote === note.quote)) continue
            s.notes.push({ ...note, part, source: source!.n })
            count++
          }
          if (c.steps < limits.linkSteps)
            for (const l of links)
              offer(part, c.steps + 1, { url: l.url, title: l.words, snippet: `linked from ${siteOf(page.url)}` })
        }
        yield* step(count, "", title, page.url)
        return true
      })

    /** Reads the best of what is new, a few at once and never two of one site. */
    const readLevel = Effect.gen(function* () {
      yield* doing("choosing")
      const offered = fresh
      fresh = []
      const picks: Array<Array<Candidate>> = []
      for (const [at, part] of s.parts.entries()) {
        const mine = offered.filter((c) => c.parts[0] === at).slice(0, OFFERED)
        picks.push(mine.length < 2 ? mine : yield* pick(model, part, mine, 5, date))
      }
      const queue: Array<Candidate> = []
      for (let i = 0; picks.some((p) => i < p.length); i++) for (const p of picks) if (p[i]) queue.push(p[i]!)
      yield* doing("reading")
      const level = new Map<string, number>()
      let good = 0
      const most = Math.min(limits.pagesPerLevel, limits.pages - pages)
      while (good < most && tried < limits.tried) {
        const batch: Array<Candidate> = []
        const size = Math.min(limits.fetchedAtOnce, most - good, limits.tried - tried)
        for (let i = 0; i < queue.length && batch.length < size;) {
          const site = siteOf(queue[i]!.url)
          if ((perSite.get(site) ?? 0) >= limits.perSite || (level.get(site) ?? 0) >= SITE_PER_LEVEL) {
            queue.splice(i, 1)
            continue
          }
          if (batch.some((c) => siteOf(c.url) === site)) {
            i++
            continue
          }
          perSite.set(site, (perSite.get(site) ?? 0) + 1)
          level.set(site, (level.get(site) ?? 0) + 1)
          batch.push(...queue.splice(i, 1))
        }
        if (batch.length === 0) break
        const read = yield* Effect.forEach(batch, readOne, { concurrency: limits.fetchedAtOnce })
        good += read.filter(Boolean).length
      }
    })

    // Each sub-question's first search comes before any second one.
    let wanted = [0, 1].flatMap((i) =>
      s.parts.flatMap(({ searches }, part) => (searches[i] === undefined ? [] : { part, words: searches[i] }))
    )
    for (s.level = 1; ; s.level++) {
      const before = s.notes.length
      const left = Math.min(limits.searchesPerLevel, limits.searches - searched.size)
      let configured = true
      yield* doing("searching")
      for (const { part, words } of wanted
        .filter(({ words }) => !searched.has(plain(words).text))
        .slice(0, Math.max(0, left))) {
        if (searched.has(plain(words).text)) continue
        searched.add(plain(words).text)
        configured = yield* searchFor(part, words)
        if (!configured || failed >= MANY_FAILED) break
      }
      yield* readLevel
      if (!configured || failed >= MANY_FAILED) return
      if (s.level >= limits.levels || pages >= limits.pages || tried >= limits.tried) return
      // The first level may only have met pages that refuse their readers.
      if (s.notes.length === before && (s.level > 1 || before > 0)) return
      const most = Math.min(limits.searchesPerLevel, limits.searches - searched.size)
      yield* doing("checking")
      const now = yield* next(model, s, Math.max(1, most), date)
      s.missing = [...now.missing]
      yield* w.changed
      if (now.enough) return
      wanted = most <= 0 ? [] : now.searches.filter(({ words }) => !searched.has(plain(words).text))
      if (wanted.length === 0 && fresh.length === 0) return
    }
  })

/**
 * Looks, unless only what is there should be written up, and writes the report. finish ends the looking
 * early. Fails when the model can't be asked any more; what was found stays in s.
 */
export const run = (s: State, w: World, finish: Effect.Effect<void>, looks = true): Effect.Effect<void, AskError> =>
  Effect.gen(function* () {
    const began = yield* Clock.currentTimeMillis
    if (looks) {
      s.status = "looking"
      yield* w.changed
      yield* Effect.raceFirst(look(s, w), finish).pipe(Effect.timeoutOption(w.limits.lookMs))
    }
    const searches = s.steps.filter((x) => x.kind === "search")
    // Not finding anything out there and not getting to search are two things.
    if (searches.length > 0 && searches.every((x) => x.error !== ""))
      return yield* new AskError({ reason: "gone", message: searches.at(-1)!.error })
    s.status = "writing"
    yield* w.changed
    const pieces = noPieces()
    const left = Math.max(60_000, w.limits.totalMs - ((yield* Clock.currentTimeMillis) - began))
    if (s.notes.length > 0) yield* write(w.model, s, pieces, yield* today, w.changed).pipe(Effect.timeoutOption(left))
    s.report = compose(s, pieces)
  })
