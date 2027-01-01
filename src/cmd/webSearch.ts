// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `web-search`: which search service Chat and research use, and keeping one for `configure` too. */
import { Effect } from "effect"
import { loadAccess } from "../auth/access.ts"
import { type Ctx, inputf, type Option } from "../cli/cli.ts"
import {
  type Chosen,
  chosenService,
  meant,
  publicService,
  sentToday,
  triedSays,
  tryService
} from "../websearch/chosen.ts"
import { KNOWN, OTHER, SEARXNG } from "../websearch/known.ts"
import { MOST_PER_DAY } from "../websearch/other.ts"
import { ALLOWED, setWebSearch } from "../websearch/setup.ts"
import { type Cmd, withEnv } from "./common.ts"
import { type Env, storeOf } from "./env.ts"
import { commandError } from "./errors.ts"
import { intOpt, secretFromEnv } from "./options.ts"

const CHANGED =
  "The search service was changed or turned off meanwhile, so nothing was saved. Run local-base web-search show to see it, then try again."

/**
 * Keeps a search service, or turns web search off without one, and says who may search then. `read` is what it was
 * made from, if anything.
 */
export const keepWebSearch = (
  c: Ctx,
  e: Env,
  chosen: Chosen | undefined,
  read?: { readonly kept: Chosen | undefined }
) =>
  Effect.gen(function* () {
    const signIn = chosen === undefined ? undefined : yield* loadAccess(e.root.dir)
    const { roles, nobody, command } = yield* setWebSearch(storeOf(e), chosen, true, signIn, read).pipe(
      Effect.catchTag("ChangedMeanwhile", () => Effect.fail(commandError(CHANGED)))
    )
    for (const { id, name } of roles) {
      yield* e.audit.change(ALLOWED.area, ALLOWED.action, ALLOWED.targetKind, id)
      c.info`The role ${name} may now search the web in Chat.`
    }
    if (nobody === "roles") {
      c.info`No role was let search the web, so nobody who signs in can yet. To let one: ${command ?? "local-base access policy grant <role> --permissions web:search"}`
    } else if (nobody === "sign-in") {
      c.info`Nobody who signs in may search the web yet. Run the local-base access command that set up sign-in again, with --permissions ${[...(signIn?.permissions ?? []), "web:search"].join(",")}, then local-base restart.`
    }
    // Without the address: it can say where someone's own server is.
    yield* e.audit.change("config", chosen === undefined ? "clear" : "save", "web-search", "")
  })

const SHOWN = 3
/** An address alone is for the kind of service that is saved. */
const GOING_BACK = " For a SearXNG, which needs none, add --service searxng."

const opt = (name: string, value: string, help: string): Option => ({ name, value, help })
const SERVICES = [SEARXNG, ...KNOWN.map((k) => k.id), OTHER]

/** Each option that gives a part of the service, and the part. */
const PARTS = {
  service: "service",
  address: "address",
  method: "method",
  "query-field": "query_field",
  "key-in": "key_in",
  "key-name": "key_name",
  results: "results_at",
  "url-field": "url_field",
  "title-field": "title_field",
  "text-field": "text_field"
} as const

const OPTIONS: ReadonlyArray<Option> = [
  opt("service", `<${SERVICES.join("|")}>`, "Which service; without it, the kind that is saved, or else a SearXNG"),
  opt("address", "<url>", "Where it takes requests, with any fixed fields, such as ?count=20"),
  opt("key-env", "<ENVIRONMENT_VARIABLE>", "Variable that holds the service's key"),
  opt("key-in", "<header|field|none>", "Where the key goes (default header)"),
  opt("key-name", "<name>", "The header or field the key goes in; a header without one is Authorization: Bearer"),
  opt("method", "<get|json|form>", "How the search words are sent: in the address, as JSON or as a form (default get)"),
  opt("query-field", "<name>", "The field the search words go in (default q)"),
  opt("results", "<place>", "Where the list of results is, such as web.results; empty finds it"),
  opt("url-field", "<name>", "A result's address; empty finds it"),
  opt("title-field", "<name>", "A result's title; empty finds it"),
  opt("text-field", "<name>", "A result's short text; empty finds it"),
  opt("per-day", "<searches>", "Searches a day at most, 0 for any number (default 100; SearXNG has no limit)")
]

/** The service the options and what is kept come to, tried with one search. */
const tried = (c: Ctx, e: Env) =>
  Effect.gen(function* () {
    const given: Record<string, string | number | undefined> = {}
    for (const [option, part] of Object.entries(PARTS)) if (c.has(option)) given[part] = c.string(option).trim()
    given["key"] = (yield* secretFromEnv(c, "key-env", "keyEnv", "Search service key")) || undefined
    given["per_day"] = yield* intOpt(c, "per-day", 0, MOST_PER_DAY)
    const store = storeOf(e)
    const kept = yield* chosenService(store)
    const back = given["address"] && !given["service"] && !given["key"] && kept?.shape !== undefined ? GOING_BACK : ""
    const wanted = yield* Effect.fromResult(meant(given, kept)).pipe(
      Effect.mapError((w) => inputf(w.field === "key" ? w.message + back : w.message))
    )
    c.info`Searching once for the word “wikipedia”.`
    const { chosen, found } = yield* tryService(store.sql, wanted).pipe(Effect.mapError((w) => commandError(w.message)))
    c.info`${triedSays(found.length, publicService(chosen).service)}`
    for (const f of found.slice(0, SHOWN)) c.info`  ${f.title}\n    ${f.url}`
    describe(c, chosen)
    return { chosen, kept, data: { ...publicService(chosen), results: found.length, found: found.slice(0, SHOWN) } }
  })

const describe = (c: Ctx, { address, shape, key }: Chosen) => {
  c.info`Service: ${shape === undefined ? SEARXNG : shape === "unreadable" ? "its settings can’t be read; save it again" : shape.service}`
  c.info`Address: ${address}`
  if (typeof shape !== "object") return
  const where =
    shape.key_in === "field" ? `in the field ${shape.key_name}` : `in the header ${shape.key_name || "Authorization"}`
  c.info`Key: ${shape.key_in === "none" ? "none" : key === "" ? "missing; give it again with --key-env" : where}`
  c.info`Words: ${shape.method}, in the field ${shape.query_field}`
  c.info`Results: ${shape.results_at} (address ${shape.url_field}, title ${shape.title_field || "none"}, text ${shape.text_field || "none"})`
  c.info`Searches a day: ${shape.per_day === 0 ? "any number" : shape.per_day}`
}

export const webSearchCommand = (): Cmd => ({
  name: "web-search",
  summary: "Choose the search service that Chat uses",
  sub: [
    {
      name: "show",
      summary: "Show the search service, without its key",
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          const chosen = yield* chosenService(storeOf(e))
          if (chosen === undefined) {
            c.info`Web search is off.`
            return { address: null }
          }
          describe(c, chosen)
          const sent = yield* sentToday(storeOf(e).sql)
          const counted = typeof chosen.shape === "object" && chosen.shape.per_day > 0
          if (counted) c.info`Sent today: ${sent}`
          return { ...publicService(chosen), ...(counted ? { sent_today: sent } : {}) }
        })
      )
    },
    {
      name: "set",
      summary: "Try a search service with one search, and use it if that works",
      examples: [
        "local-base web-search set --service searxng --address http://127.0.0.1:8080",
        "local-base web-search set --service kagi --key-env KAGI_KEY",
        "local-base web-search set --service other --address https://search.example/api --key-env SEARCH_KEY"
      ],
      options: OPTIONS,
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          const { chosen, kept, data } = yield* tried(c, e)
          yield* keepWebSearch(c, e, chosen, { kept })
          c.info`Saved.`
          return data
        })
      )
    },
    {
      name: "test",
      summary: "Try a search service, or the saved one, and save nothing",
      options: OPTIONS,
      run: withEnv((c, e) => Effect.map(tried(c, e), ({ data }) => data))
    },
    {
      name: "off",
      summary: "Turn web search off and delete the service's key",
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          yield* keepWebSearch(c, e, undefined)
          c.info`Web search is off.`
          return { address: null }
        })
      )
    }
  ]
})
