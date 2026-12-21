// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Keeps the remote catalog feed current (internal/catalog/scheduler.go, TS feed-scheduler): one
 * check at start, then every hour; each check downloads only when the cached copy is older than a
 * day. An update reloads the catalog in place.
 */
import { Duration, Effect, Result, Schedule } from "effect"
import { boundedText } from "../obs/event.ts"
import { Group } from "../obs/handler.ts"
import { parseUrl } from "./annotations.ts"
import type { Catalog } from "./catalog.ts"
import { FEED_CHECK_INTERVAL, loadRoot, refreshFeed, type RefreshOptions } from "./feed.ts"

const pct = (b: number) => "%" + b.toString(16).toUpperCase().padStart(2, "0")
const PATH_KEEP = /^[A-Za-z0-9\-_.~$&+,/:;=@]$/
const ENCODED_PATH_KEEP = /^[A-Za-z0-9\-_.~$&+,/:;=@!'()*\[\]%]$/

/** Go's escape(s, encodePath). */
const escapePath = (s: string): string => {
  let out = ""
  for (const b of new TextEncoder().encode(s)) {
    const c = String.fromCharCode(b)
    out += b < 0x80 && PATH_KEEP.test(c) ? c : pct(b)
  }
  return out
}

/** Go's escape(host, encodeHost) for a host url.Parse accepted: only `%` and non-ASCII bytes change. */
const escapeHost = (s: string): string => {
  let out = ""
  for (const b of new TextEncoder().encode(s)) out += b >= 0x80 || b === 0x25 ? pct(b) : String.fromCharCode(b)
  return out
}

/** A feed URL fit for a log (Go's FeedURLForDiagnostics): credentials, query and fragment dropped. */
export const feedUrlForDiagnostics = (raw: string): string => {
  const u = parseUrl(raw)
  if (u === undefined || u.scheme === "" || u.host === "") return "<invalid>"
  // URL.EscapedPath: the path as written when that is validly escaped, else Go's own escaping.
  const authorityAt = raw.indexOf("//") + 2
  const rawPath = (raw.slice(authorityAt).match(/^[^/?#]*([^?#]*)/) ?? [])[1] ?? ""
  const path =
    rawPath === "" ? "/" : [...rawPath].every((c) => ENCODED_PATH_KEEP.test(c)) ? rawPath : escapePath(u.path)
  return `${u.scheme}://${escapeHost(u.host)}${path}`
}

const short = (s: string) => boundedText(s, 512)

const annotations = (attributes: ReadonlyArray<readonly [string, unknown]>) => ({
  event: "",
  category: "gateway",
  component: "catalog-feed",
  runtime: "gateway",
  attributes: new Group(attributes)
})

/**
 * One feed check for the scheduler: refresh, reload the catalog in place on an update, and log a
 * failure once until it changes. Each call of the returned effect is one check.
 */
export const makeFeedCheck = (rootDir: string, cat: Catalog, options: RefreshOptions = {}) => {
  let lastError = ""
  return Effect.gen(function* () {
    const res = yield* refreshFeed(rootDir, options)
    switch (res.outcome) {
      case "updated": {
        lastError = ""
        const next = yield* Effect.result(loadRoot(rootDir))
        if (Result.isFailure(next)) {
          yield* Effect.logWarning("The updated catalog could not be loaded; the previous one stays in use.").pipe(
            Effect.annotateLogs({
              ...annotations([["error", short(next.failure.message)]]),
              event: "catalog_feed.reload_failed"
            })
          )
          return
        }
        cat.replace(next.success)
        yield* Effect.logInfo("Loaded a new remote catalog feed.").pipe(
          Effect.annotateLogs({
            ...annotations([["url", short(feedUrlForDiagnostics(res.url))]]),
            event: "catalog_feed.updated"
          })
        )
        return
      }
      case "failed":
        if (res.error === lastError) return
        lastError = res.error
        yield* Effect.logWarning(
          "The remote catalog feed could not be refreshed; the last good copy stays in use."
        ).pipe(
          Effect.annotateLogs({
            ...annotations([
              ["url", short(feedUrlForDiagnostics(res.url))],
              ["error", short(res.error)]
            ]),
            event: "catalog_feed.refresh_failed"
          })
        )
        return
      default:
        lastError = ""
    }
  })
}

/**
 * The scheduler: a check now, then one every {@link FEED_CHECK_INTERVAL}, until interrupted. Fork
 * it in the gateway's scope (`Effect.forkScoped`).
 */
export const feedScheduler = (rootDir: string, cat: Catalog, options: RefreshOptions = {}) =>
  makeFeedCheck(rootDir, cat, options).pipe(
    Effect.repeat(Schedule.spaced(Duration.millis(FEED_CHECK_INTERVAL))),
    Effect.asVoid,
    Effect.withSpan("catalog.feedScheduler")
  )
