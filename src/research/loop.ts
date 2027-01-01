// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Research: plan, then search, read and look for gaps level by level, then a report. It holds no HTTP and
 * keeps nothing: it is given a model, a search and a reader, and works on a state that others may look at.
 */
import { Clock, Deferred, Effect, Result, Semaphore } from "effect"
import type { WebSearchError } from "../websearch/errors.ts"
import type { LinkedPage } from "../websearch/page.ts"
import { plainLine } from "../websearch/text.ts"
import { AskError, type Model } from "./ask.ts"
import { plain } from "../websearch/words.ts"
import type { Limits } from "./limits.ts"
import { compose, noPieces, write } from "./report.ts"
import { kindOf, type SearchService } from "../websearch/service.ts"
import { pageKey, siteOf } from "../websearch/address.ts"
import { fingerprint, repeats } from "./copies.ts"
import type { State } from "./state.ts"
import { type Candidate, next, pick, plan, type Search, takeNotes } from "./steps.ts"

export interface World {
  readonly model: Model
  /** An AskError from either ends the research. */
  readonly search: SearchService<AskError>
  readonly read: (address: string) => Effect.Effect<LinkedPage, WebSearchError | AskError>
  readonly limits: Limits
  /** Said after each change of the state. */
  readonly changed: Effect.Effect<void>
}

/** The date where this computer is. */
const today = Effect.map(Clock.currentTimeMillis, (ms) => {
  const d = new Date(ms)
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, "0")).join("-")
})

/** Fills in the plan. chat is what of the chat the question may refer to. */
export const makePlan = (s: State, chat: string, w: World) =>
  Effect.gen(function* () {
    const made = yield* plan(w.model, s.question, chat, yield* today, w.limits.parts)
    s.question = made.question
    s.parts = made.parts.map((p) => p)
  })

/** What came of a search or a page. What ends the research isn't caught. */
const attempt = <A, E>(f: Effect.Effect<A, E | AskError>) =>
  f.pipe(
    Effect.map((a): Result.Result<A, E> => Result.succeed(a)),
    Effect.catch((e) => (e instanceof AskError ? Effect.fail(e) : Effect.succeed<Result.Result<A, E>>(Result.fail(e))))
  )

/** How many candidates of a sub-question a level looks at. */
const OFFERED = 20
const SITE_PER_LEVEL = 2

interface Wanted extends Search {
  /** How many searches had been answered when this one was first refused. */
  refusedAt?: number
}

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
    /** Found and not looked at yet, and links in pages, which wait until the results have been read. */
    let fresh: Array<Candidate> = []
    let links: Array<Candidate> = []
    /** Searches asked for, each time one is: a refused one goes out again. */
    let sent = 0
    let answered = 0
    let refusals = 0
    /** Searching is over for this research, or rests after a refusal. */
    let over = false
    let resting = false
    let pages = 0
    let tried = 0
    // Rung when a search has changed what there is to read.
    let bell = Deferred.makeUnsafe<void>()
    const ring = Effect.suspend(() => {
      const rung = bell
      bell = Deferred.makeUnsafe<void>()
      return Deferred.succeed(rung, undefined)
    })

    const offer = (part: number, steps: number, found: { url: string; title: string; snippet: string }) => {
      const key = pageKey(found.url)
      const known = seen.get(key)
      if (known !== undefined) {
        if (!known.parts.includes(part)) known.parts.push(part)
        return
      }
      const candidate: Candidate = { ...found, parts: [part], steps }
      seen.set(key, candidate)
      ;(steps === 0 ? fresh : links).push(candidate)
    }

    const doing = (what: string) =>
      Effect.suspend(() => {
        if (s.doing === what) return Effect.void
        s.doing = what
        return w.changed
      })

    /**
     * Works through a queue of searches. A refused one goes to its end, and searching rests, longer each time.
     * Nobody can tell a search that finds nothing from one that was refused, so one refused again after others
     * were answered counts as finding nothing.
     */
    const search = (queue: Array<Wanted>) =>
      Effect.gen(function* () {
        while (queue.length > 0 && !over) {
          sent++
          const q = queue[0]!
          const got = yield* attempt(w.search(q.words, kindOf(q.where)))
          queue.shift()
          const ok = got._tag === "Success"
          const [count, error] = ok ? [got.success.length, ""] : [0, got.failure.message]
          s.steps.push({ kind: "search", text: q.words, url: "", count, error })
          if (ok) {
            answered++
            refusals = 0
            for (const f of got.success) offer(q.part, 0, f)
          } else if (q.refusedAt === undefined || q.refusedAt === answered) {
            q.refusedAt ??= answered
            queue.push(q)
            over = !got.failure.later || ++refusals > limits.pausesMs.length
          }
          over ||= queue.length > 0 && sent >= limits.searches
          s.unanswered = queue.filter((x) => over || x.refusedAt !== undefined).map((x) => x.words)
          resting = !ok && !over && queue.length > 0
          yield* w.changed
          yield* ring
          if (resting) yield* Effect.sleep(limits.pausesMs[refusals - 1] ?? 0)
          resting = false
        }
      })

    /** Reads one page. True when it could be read. */
    const readOne = (c: Candidate) =>
      Effect.gen(function* () {
        tried++
        const got = yield* attempt(w.read(c.url))
        const step = (count: number, error: string, title = c.title, url = c.url) => {
          s.steps.push({ kind: "page", text: plainLine(title, 200), url, count, error })
          return w.changed
        }
        if (got._tag === "Failure") {
          // A site that refuses one page mostly refuses the next.
          const site = siteOf(c.url)
          perSite.set(site, (perSite.get(site) ?? 0) + 1)
          yield* step(0, got.failure.message)
          return false
        }
        const page = got.success
        const key = pageKey(page.url)
        if (readKeys.has(key)) {
          yield* step(0, "This is a page that was found already.")
          return false
        }
        readKeys.add(key)
        pages++
        const print = fingerprint(page.text)
        const read = plain(page.text)
        const title = page.title || c.title
        let count = 0
        const { notes, links: leads } = yield* asking.withPermit(takeNotes(model, s.parts, c.parts[0]!, page, read))
        if (notes.length > 0) {
          const n = s.from + s.sources.length
          const copied = [...prints].find(([, other]) => repeats(print, other))?.[0] ?? 0
          s.sources.push({ n, url: page.url, title: plainLine(title, 200), date: page.date, copyOf: copied })
          if (copied === 0) prints.set(n, print)
          s.notes.push(...notes.map((note) => ({ ...note, source: n })))
          count = notes.length
        }
        if (c.steps < limits.linkSteps)
          for (const l of leads)
            offer(c.parts[0]!, c.steps + 1, { url: l.url, title: l.words, snippet: `linked from ${siteOf(page.url)}` })
        yield* step(count, "", title, page.url)
        return true
      })

    /**
     * Reads the best of what is new, a few at once and never two of one site, while searches still bring more.
     * done says that none will.
     */
    const readLevel = (parts: number, done: () => boolean) =>
      Effect.gen(function* () {
        const queue: Array<Candidate> = []
        const level = new Map<string, number>()
        const perPart = new Map<number, number>()
        const most = Math.min(limits.pagesPerLevel, limits.pages - pages)
        const add = (to: Map<unknown, number>, key: unknown) => to.set(key, (to.get(key) ?? 0) + 1)
        let good = 0
        while (good < most && tried < limits.tried) {
          // While searching rests or is over, links are what is left to go on with.
          if (fresh.length === 0 && queue.length === 0 && (resting || over)) {
            fresh = links
            links = []
          }
          if (fresh.length > 0) {
            const offered = fresh
            fresh = []
            yield* doing("choosing")
            const picks: Array<ReadonlyArray<Candidate>> = []
            for (const [at, part] of s.parts.entries()) {
              const mine = offered.filter((c) => c.parts[0] === at).slice(0, OFFERED)
              picks.push(mine.length < 2 ? mine : yield* pick(model, part, mine, 5, date))
            }
            for (let i = 0; picks.some((p) => i < p.length); i++)
              for (const p of picks) if (p[i] !== undefined) queue.push(p[i]!)
          }
          // The first sub-questions to be searched for don't take the pages of the others.
          const share = done() ? most : Math.ceil(most / Math.max(1, parts))
          const batch: Array<Candidate> = []
          const size = Math.min(limits.fetchedAtOnce, most - good, limits.tried - tried)
          for (let i = 0; i < queue.length && batch.length < size;) {
            const c = queue[i]!
            const site = siteOf(c.url)
            // Another address may have led to it.
            const known = readKeys.has(pageKey(c.url))
            if (known || (perSite.get(site) ?? 0) >= limits.perSite || (level.get(site) ?? 0) >= SITE_PER_LEVEL) {
              queue.splice(i, 1)
              continue
            }
            if (batch.some((c) => siteOf(c.url) === site) || (perPart.get(c.parts[0]!) ?? 0) >= share) {
              i++
              continue
            }
            add(perSite, site)
            add(level, site)
            add(perPart, c.parts[0])
            batch.push(...queue.splice(i, 1))
          }
          if (batch.length > 0) {
            yield* doing("reading")
            const read = yield* Effect.forEach(batch, readOne, { concurrency: limits.fetchedAtOnce })
            good += read.filter(Boolean).length
          } else if (done()) {
            if (fresh.length === 0 && !(over && links.length > 0)) return
          } else if (fresh.length === 0) {
            yield* doing(resting ? "waiting" : "searching")
            yield* Effect.suspend(() => Deferred.await(bell))
          }
        }
      })

    // Each sub-question's first search comes before any second one.
    let wanted: Array<Wanted> = [0, 1].flatMap((i) =>
      s.parts.flatMap(({ searches, where }, part) =>
        searches[i] === undefined ? [] : { part, words: searches[i], where }
      )
    )
    for (s.level = 1; ; s.level++) {
      const before = s.notes.length
      const left = Math.max(0, Math.min(limits.searchesPerLevel, limits.searches - sent))
      const queue = wanted.filter(({ words }) => {
        const key = plain(words).text
        if (searched.has(key)) return false
        searched.add(key)
        return true
      })
      // The rest may be asked for again, by what is learned until then.
      for (const { words } of queue.splice(left)) searched.delete(plain(words).text)
      const parts = new Set(queue.map((q) => q.part)).size
      fresh.push(...links)
      links = []
      let done = queue.length === 0
      const searching = Effect.andThen(
        search(queue),
        Effect.suspend(() => {
          done = true
          return Effect.andThen(ring, Effect.never)
        })
      )
      yield* Effect.raceFirst(
        readLevel(parts, () => done),
        searching
      )
      if (over || s.level >= limits.levels || pages >= limits.pages || tried >= limits.tried) return
      // The first level may only have met pages that refuse their readers.
      if (s.notes.length === before && (s.level > 1 || before > 0)) return
      const most = Math.min(limits.searchesPerLevel, limits.searches - sent)
      yield* doing("checking")
      const now = yield* next(model, s, Math.max(1, most), date)
      s.missing = [...now.missing]
      yield* w.changed
      // Enough pages may have been read before every search was sent.
      wanted = [...queue, ...(most <= 0 ? [] : now.searches.filter(({ words }) => !searched.has(plain(words).text)))]
      for (const { words } of queue) searched.delete(plain(words).text)
      if (now.enough || (wanted.length === 0 && fresh.length === 0 && links.length === 0)) return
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
    if (searches.length > 0 && searches.every((x) => x.error !== "")) {
      const again =
        searches.length === 1
          ? ""
          : ` It was asked ${searches.length} times, with growing pauses. A search service with more engines is refused less often.`
      return yield* new AskError({ reason: "gone", message: searches.at(-1)!.error + again })
    }
    s.status = "writing"
    yield* w.changed
    const pieces = noPieces()
    const left = Math.max(60_000, w.limits.totalMs - ((yield* Clock.currentTimeMillis) - began))
    if (s.notes.length > 0) yield* write(w.model, s, pieces, yield* today, w.changed).pipe(Effect.timeoutOption(left))
    s.report = compose(s, pieces)
  })
