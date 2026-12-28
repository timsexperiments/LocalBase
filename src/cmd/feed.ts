// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `models feed status|refresh|use`. These need no database: they read and
 * write the feed settings and cache under the root.
 */
import { Effect } from "effect"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { environment } from "../conf/environment.ts"
import * as audit from "../audit/audit.ts"
import {
  type FeedStatus,
  loadRoot,
  PUBLISHED_FEED_URL,
  readFeedSettings,
  refreshFeed,
  status,
  writeFeedSettings
} from "../catalog/feed.ts"
import { feedUrlProblem } from "../catalog/annotations.ts"
import { inputf } from "../cli/cli.ts"
import { struct } from "../shared/json.ts"
import * as root from "../root/root.ts"
import type { Cmd } from "./common.ts"
import { refreshGateway } from "./gateway.ts"
import { isObject } from "../shared/guards.ts"

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  default: "the default",
  settings: "set with `local-base models feed use`",
  environment: "set by " + environment.catalogFeedUrl.name
}

/** The human lines for a feed's status. */
const feedStatusLines = (s: FeedStatus): Array<string> => {
  const lines = [`Feed:      ${s.url ?? "Off"} (${SOURCE_LABELS[s.source] ?? ""})`]
  if (s.problem !== null) lines.push("Warning:   " + s.problem)
  if (!s.enabled) return lines
  if (s.fetchedAt !== null) lines.push("Fetched:   " + s.fetchedAt + (s.stale ? " (due for a refresh)" : ""))
  else lines.push("Fetched:   Never; the built-in catalog is in use")
  if (s.checkedAt !== null && (s.fetchedAt === null || s.checkedAt !== s.fetchedAt)) {
    lines.push("Checked:   " + s.checkedAt)
  }
  if (s.revision !== null) lines.push("Revision:  " + s.revision)
  if (s.fetchedAt !== null) {
    const skipped = s.skipped > 0 ? ` · ${s.skipped} skipped as invalid` : ""
    lines.push(
      `Models:    ${s.entries} in the feed · ${s.added.length} added (community) · ${s.builtIn} already built in${skipped}`
    )
    if (s.schemaVersion !== null) {
      if (s.schemaVersion < 2) lines.push(`Schema:    version ${s.schemaVersion} (no annotations)`)
      else {
        const extra = s.annotationsSkipped > 0 ? ` · ${s.annotationsSkipped} skipped as invalid` : ""
        lines.push(`Schema:    version ${s.schemaVersion} · ${s.annotations} annotation(s)${extra}`)
      }
    }
  }
  if (s.lastError !== null) lines.push("Last error: " + s.lastError)
  return lines
}

const feedRoot = (globalRoot: string) => Effect.flatMap(root.resolve(globalRoot), root.canonical)

/** The feed's status as the API returns it. */
const currentFeedStatus = (dir: string) =>
  Effect.gen(function* () {
    const cat = yield* Effect.option(loadRoot(dir))
    const st = yield* status(dir, cat._tag === "Some" ? cat.value : undefined, Date.now())
    return struct({ ...st })
  })

export const feedCommand = (): Cmd => ({
  name: "feed",
  summary: "Manage the remote catalog feed",
  sub: [
    {
      name: "refresh",
      summary: "Download the remote catalog feed now if it is due",
      examples: ["local-base models feed refresh", "local-base models feed refresh --force"],
      options: [{ name: "force", bool: true, help: "Download even if the cached feed is less than a day old" }],
      run: (c) =>
        Effect.gen(function* () {
          const dir = yield* feedRoot(c.global.root)
          const res = yield* refreshFeed(dir, { force: c.optBool("force") === true })
          if (res.outcome === "updated") yield* refreshGateway(c, new root.Root(dir))
          const st = yield* currentFeedStatus(dir)
          switch (res.outcome) {
            case "disabled":
              c.info`The remote catalog feed is off, so nothing was downloaded. Turn it on with \`local-base models feed use on\`.`
              break
            case "fresh":
              c.info`The cached feed is less than a day old; nothing was downloaded. Use --force to download it now.`
              break
            case "unchanged":
              c.info`The feed has not changed.`
              break
            case "updated":
              c.info`Downloaded the feed: ${st.added.length} community model(s) added to the catalog.`
              break
            case "failed": {
              const tail =
                st.fetchedAt !== null ? " The last good copy stays in use." : " The built-in catalog stays in use."
              c.error`The feed could not be refreshed: ${res.error}${tail}`
              break
            }
          }
          for (const l of feedStatusLines(st)) c.info`${l}`
          return { outcome: res.outcome, error: res.error === "" ? null : res.error, feed: st }
        }),
      exitCodeFor: (data) => (isObject(data) && data["outcome"] === "failed" ? 1 : 0)
    },
    {
      name: "status",
      summary: "Show the remote catalog feed in use and when it was fetched",
      examples: ["local-base models feed status"],
      run: (c) =>
        Effect.gen(function* () {
          const dir = yield* feedRoot(c.global.root)
          const st = yield* currentFeedStatus(dir)
          for (const l of feedStatusLines(st)) c.info`${l}`
          return { feed: st }
        })
    },
    {
      name: "use",
      summary: "Turn the remote catalog feed on or off, or choose its URL",
      usage: "<feed>",
      minArgs: 1,
      maxArgs: 1,
      examples: [
        "local-base models feed use on",
        "local-base models feed use off",
        "local-base models feed use https://example.com/catalog/feed.json"
      ],
      run: (c) =>
        Effect.gen(function* () {
          const dir = yield* feedRoot(c.global.root)
          const feed = c.args[0] ?? ""
          if (feed !== "on" && feed !== "off") {
            if (feed === "") return yield* inputf("feed: Too small: expected string to have >=1 characters")
            const p = feedUrlProblem(feed)
            if (p !== "") return yield* inputf(`feed: ${p}`)
          }
          if (!existsSync(join(dir, ".localbase-root.json"))) {
            return yield* inputf(`${dir} is not a LocalBase root yet. Run \`local-base init\` first.`)
          }
          yield* writeFeedSettings(dir, feed === "off" ? "" : feed === "on" ? PUBLISHED_FEED_URL : feed)
          // None when the root can't be opened.
          const opened = yield* Effect.option(root.open(dir))
          const audited = opened._tag === "Some" ? audit.make(opened.value, c.stderr) : undefined
          // The URL isn't named: it can carry a credential.
          if (audited !== undefined) yield* audited.change("feed", "use", "feed", "")
          const s = yield* readFeedSettings(dir)
          if (s.source === "environment")
            c.error`Saved, but ${environment.catalogFeedUrl.name} is set and takes precedence while it is.`
          if (feed === "off") c.info`The remote catalog feed is off. Only the built-in and user catalogs load.`
          else if (feed === "on") c.info`Using the published LocalBase feed.`
          else c.info`Using the feed at ${feed}.`
          if (s.url !== "" && feed !== "off") {
            c.info`Run \`local-base models feed refresh\` to download it now; a running gateway checks within the hour.`
          }
          yield* refreshGateway(c, new root.Root(dir))
          const data: Record<string, unknown> = { feed: yield* currentFeedStatus(dir) }
          return audited !== undefined ? audited.withResult(data) : data
        })
    }
  ]
})
