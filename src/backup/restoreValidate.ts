// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Checking everything a backup holds, with the validators the gateway uses, and writing the staged
 * database's fixes. It is the staged copy, and nothing else is touched.
 */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import * as fs from "node:fs"
import { basename, join } from "node:path"
import { loadProfiles } from "../acquire/profiles.ts"
import { loadAccess } from "../auth/access.ts"
import { loadEmail } from "../auth/email.ts"
import { normalizePolicy } from "../auth/policy.ts"
import { loadPolicy } from "../auth/policyStore.ts"
import * as backends from "../backends/backends.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { loadRoot as loadCatalogRoot } from "../catalog/feed.ts"
import { validateModels } from "../conf/conf.ts"
import { compareBytes } from "../shared/order.ts"
import { decodeModel, validate as validateModel } from "../models/model.ts"
import { NAMES_HERE } from "../shared/fileName.ts"
import { backendHost } from "../runtime/plan.ts"
import { plain } from "../secrets/vault.ts"
import * as Store from "../store/store.ts"
import { path as voicePath } from "../voices/voices.ts"
import { count, exec, rows, text } from "./db.ts"
import { BackupError, failure, messageOf, Refused, refuse } from "./errors.ts"
import { compareGrants, GRANTS_CHANGED_CAUTION, GRANTS_UNKNOWN_CAUTION, liveGrants, readGrants } from "./grants.ts"
import { bindingsOf, checkBindingRows, unboundNote } from "./issuers.ts"
import { backendProblem, describe } from "./layout.ts"
import type { Manifest } from "./manifest.ts"
import { WEB_SEARCH_KEY, WEB_SEARCH_OTHER_KEY, WEB_SEARCH_SECRET_KEY } from "../store/settings.ts"
import { dropOrphans } from "../store/tools.ts"
import { OWN_SETTINGS, backupOwnSettings, liveOwnSettings, ownSettingsReport } from "./ownSettings.ts"
import { bounded, putBack } from "../secrets/putback.ts"
import { catalogEntries, downloadCredentials } from "./reports.ts"
import { activeKeys, compareWithTarget, holdBackKeys, sortKeys } from "./restoreCompare.ts"
import { checkDatabase, ModeStayedError, settleJournalMode } from "./restoreDatabase.ts"
import type { TargetState } from "./restoreTarget.ts"
import { dropRows, hasTools, readSecrets } from "./secrets.ts"
import { liveSignIn, readSignIn, signInReport, type SignInValues } from "./signin.ts"
import { emptyReport, manifestToShow, type ModelSource, type Program, type Report, type Setting } from "./report.ts"

/**
 * Checks everything else, with the validators the gateway uses, and writes the staged database's fixes. It is
 * the staged copy, and nothing else is touched.
 */
export const validate = (
  dir: string,
  target: string,
  m: Manifest,
  state: TargetState,
  bringBack: ReadonlyArray<string>
) =>
  Effect.gen(function* () {
    const dbPath = join(dir, "local-base.db")
    yield* checkDatabase(dbPath, state.opts)
    const st = yield* Effect.acquireRelease(
      Store.open(dbPath, plain).pipe(Effect.mapError((e) => refuse("The database can't be used: %v", e))),
      (s) => Effect.ignore(s.close)
    )
    return yield* validateOpen(st.sql, dir, dbPath, target, m, state, bringBack)
  }).pipe(Effect.scoped)

const validateOpen = (
  sql: SqlClient.SqlClient,
  dir: string,
  dbPath: string,
  target: string,
  m: Manifest,
  state: TargetState,
  bringBack: ReadonlyArray<string>
) =>
  Effect.gen(function* () {
    const replacing = !state.newRoot && state.hasData
    const liveDB = state.liveDB ?? ""
    // What a backup leaves out is removed, not trusted to be absent: a crafted file can carry sessions, and
    // a restore has to sign everyone out regardless.
    yield* dropRows(sql)
    yield* exec(sql, `UPDATE config SET root = ?`, [target])
    const loaded = yield* Effect.result(Store.loadConfig({ sql, secrets: plain }))
    if (loaded._tag === "Failure" && !(loaded.failure instanceof Store.NotConfiguredError)) {
      return yield* refuse("The settings can't be read: %v", loaded.failure)
    }
    const cfg = loaded._tag === "Success" ? loaded.success : undefined
    // The gateway's own checks of roles, permissions, addresses and duplicates.
    const policy = yield* loadPolicy(sql).pipe(
      Effect.mapError((e) => refuse("The access policy in this backup can't be read: %v", e))
    )
    if (policy !== undefined) {
      const bad = normalizePolicy(policy)
      if (bad !== undefined) return yield* refuse("The access policy in this backup is not valid: %v", bad)
    }

    const rep: Report = emptyReport(target, state.newRoot, manifestToShow(m))
    const access = yield* loadAccess(dir).pipe(
      Effect.mapError((e) => refuse("ui-access.json in this backup is not valid: %v", e))
    )
    if (access !== undefined) {
      for (const r of access.provider.registrations) rep.signInProviders.push(r.kind + ":" + r.id)
      if (access.provider.kind !== "direct") rep.signInProviders.push(access.provider.kind)
    }
    yield* loadEmail(dir).pipe(Effect.mapError((e) => refuse("email-delivery.json in this backup is not valid: %v", e)))
    // Checked as every use of them checks them. An origin the huggingface profile can't name is left out
    // wherever the profile is used, so it isn't a reason to refuse.
    const profiles = yield* loadProfiles(dir).pipe(
      Effect.mapError((e) => refuse("The download credentials in this backup are not valid: %v", e))
    )
    const invalid = profiles.firstInvalid()
    if (invalid !== undefined)
      return yield* refuse("The download credentials in this backup are not valid: %v", invalid)
    rep.downloadCredentials = yield* downloadCredentials(profiles)
    rep.programs = yield* checkBackends(dir)
    const cat = yield* checkCatalog(dir, cfg)
    rep.catalog = catalogEntries(cat)
    yield* checkVoices(dir, sql)
    rep.modelSources = yield* checkImported(sql)
    yield* fillCounts(sql, rep)
    yield* checkBindingRows(sql)
    const backedSignIn = yield* readSignIn(dir, sql)
    if (backedSignIn.policyErr !== undefined) {
      return yield* refuse("The access policy in this backup can't be read: %v", backedSignIn.policyErr)
    }
    let liveValues: SignInValues | undefined
    if (replacing) liveValues = yield* liveSignIn(target, liveDB, state.liveErr, state.opts)
    const signIn = signInReport(backedSignIn, liveValues)
    rep.signIn = signIn.signIn
    if (signIn.caution !== "") rep.cautions.push(signIn.caution)
    if (cfg !== undefined) {
      rep.ports = [cfg.gatewayPort, cfg.llmPort, cfg.sttPort]
      // A backend has no authentication, so it only ever listens on loopback, whatever its stored host
      // says. The report says where it will listen, not what is stored.
      rep.settings.push(
        { name: "gateway, reachable from " + reach(cfg.gatewayHost), value: `${cfg.gatewayHost}:${cfg.gatewayPort}` },
        {
          name: "chat backend, reachable from this computer only",
          value: `${backendHost(cfg.llmHost)}:${cfg.llmPort}`
        },
        {
          name: "transcription backend, reachable from this computer only",
          value: `${backendHost(cfg.sttHost)}:${cfg.sttPort}`
        }
      )
      if (cfg.otelEndpoint !== "") {
        rep.settings.push({ name: "OTLP endpoint: traces and logs go here", value: cfg.otelEndpoint })
      }
      if (cfg.otelHeaders !== "") rep.settings.push({ name: "OTLP headers", value: "set" })
    }
    rep.settings.push(...(yield* exposureSettings(sql)))
    const backedOwn = yield* backupOwnSettings(sql)
    // A root with no data has what a new one has, and it is set against that by name: "this root".
    let liveOwn: ReadonlyMap<string, string> = new Map(OWN_SETTINGS.map((o) => [o.key, o.byDefault]))
    let liveOwnErr: unknown
    if (replacing) {
      const r = yield* Effect.result(liveOwnSettings(liveDB, state.liveErr, state.opts))
      if (r._tag === "Success") liveOwn = r.success
      else {
        liveOwn = new Map()
        liveOwnErr = r.failure
      }
    }
    const own = ownSettingsReport(backedOwn, liveOwn, liveOwnErr, state.newRoot)
    rep.ownSettings = own.settings
    if (own.caution !== "") rep.cautions.push(own.caution)
    let compared = false
    if (replacing) {
      compared = yield* compareWithTarget(sql, liveDB, state.liveErr, rep, bringBack, state.opts)
    } else {
      yield* holdBackKeys(sql, rep, bringBack)
      rep.cautions.push(
        "Any key revoked or rotated since this backup was made works again here. Check them afterwards: local-base keys list"
      )
    }
    // Read once the people in it are settled, so it says who has a role after the restore.
    rep.grants = yield* readGrants(sql).pipe(
      Effect.mapError((e) => refuse("The roles in this backup can't be read: %v", e))
    )
    if (replacing) {
      const live = yield* Effect.result(liveGrants(liveDB, state.liveErr, state.opts))
      const liveErr = live._tag === "Failure" ? live.failure : undefined
      const { gone, changed } = compareGrants(rep.grants, live._tag === "Success" ? live.success : [], liveErr)
      rep.rolesGone = gone
      if (changed && liveErr !== undefined) rep.cautions.push(GRANTS_UNKNOWN_CAUTION)
      else if (changed) rep.cautions.push(GRANTS_CHANGED_CAUTION)
    }
    const bindings = yield* bindingsOf(sql, access).pipe(
      Effect.mapError((e) => refuse("The access bindings in this backup can't be read: %v", e))
    )
    rep.issuers = bindings.issuers
    rep.unbound = bindings.unbound
    rep.unboundNote = unboundNote(rep.unbound, access)
    // Nor does it bring back what went with a key or a person who stays out.
    if (yield* hasTools(sql)) yield* dropOrphans(sql)
    for (const list of [rep.keysKept, rep.keysLeftOut, rep.keysBroughtBack, rep.keysLost, rep.keysHeldBack]) {
      sortKeys(list)
    }
    if (!compared) rep.keysActive = yield* activeKeys(sql)
    // What it holds, read the way a backup reads a root, once each file has passed its own check. A file can
    // say anything about itself.
    const held = yield* readSecrets(dir, dbPath, false, state.opts, plain).pipe(
      Effect.mapError((e) => refuse("The secrets in this backup can't be read: %v", e))
    )
    rep.secrets = held.names
    for (const name of held.names) if (!m.secretNames.includes(name)) rep.secretsUnlisted.push(name)
    for (const r of m.secretsRemoved) rep.putBack.push(putBack(r))
    // This is the staged copy. Nothing has touched the root yet, whichever command is asking: a restore
    // that's still staging, or a backup checking that it would restore.
    const settle = state.opts.settle ?? settleJournalMode
    yield* settle(sql).pipe(
      Effect.mapError((e) =>
        e instanceof ModeStayedError
          ? refuse("This backup's database can't be used: its journal mode stayed %s, so nothing was changed.", e.mode)
          : refuse("The database can't be used: %v", e)
      )
    )
    return rep
  }).pipe(
    Effect.mapError((e): Refused | BackupError =>
      e instanceof Refused || e instanceof BackupError ? e : failure(messageOf(e), e)
    )
  )

const errnoOf = (e: unknown): string =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : ""

/** The custom backends a backup holds, each with the whole command line it runs. */
const checkBackends = (dir: string) =>
  Effect.gen(function* () {
    let names: Array<string>
    try {
      names = fs.readdirSync(backends.dir(dir)).sort(compareBytes)
    } catch (e) {
      if (errnoOf(e) === "ENOENT") return []
      return yield* failure(messageOf(e), e)
    }
    const builtin = backends.loadSync("")
    const out: Array<Program> = []
    for (const name of names) {
      const d = backendProblem(join(backends.dir(dir), name), builtin)
      if (d instanceof BackupError) return yield* refuse("The backend %s in this backup is not valid: %v", name, d)
      const command = d.launch?.command ?? ""
      let exists = true
      try {
        fs.statSync(command)
      } catch {
        exists = false
      }
      out.push({ backend: d.id, command: [command, ...(d.launch?.args ?? [])], exists })
    }
    return out
  })

/**
 * What opening the root will do, so a root that would refuse every command is caught here. It returns the
 * catalog it loaded, for the report.
 */
const checkCatalog = (dir: string, cfg: Store.Config | undefined) =>
  Effect.gen(function* () {
    const cat: Catalog = yield* loadCatalogRoot(dir).pipe(
      Effect.mapError((e) => refuse("The catalog in this backup is not valid: %v", e))
    )
    // The gateway only reports a bad entry. A backup leaves them out, so one here was put there.
    for (const d of cat.diagnostics) {
      if (d.tier === "user") {
        return yield* refuse("The catalog entry %s in this backup is not valid: %s", basename(d.path), d.message)
      }
    }
    if (cfg === undefined) return cat
    const issues = validateModels(cfg, cat, false)
    const first = issues[0]
    if (first !== undefined) {
      return yield* refuse("The settings in this backup are not valid: %s: %s", first.path, first.message)
    }
    return cat
  })

const checkVoices = (dir: string, sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const voices = yield* Store.voices(sql).pipe(
      Effect.mapError((e) => refuse("The voices in this backup can't be read: %v", e))
    )
    for (const v of voices) {
      const p = voicePath(dir, v.id)
      if (p === undefined) return yield* refuse("A voice in this backup has an unusable id: %q.", v.id)
      const f = yield* describe(p, v.id).pipe(
        Effect.mapError(() => refuse("The voice %s is in this backup's database, and its recording is missing.", v.id))
      )
      if (f.sha256 !== v.sha256.toLowerCase()) {
        return yield* refuse("The recording of voice %s does not match its database row.", v.id)
      }
    }
  })

/**
 * Validates rows that the file validators don't reach: a definition is JSON that names files and where they
 * come from.
 */
const checkImported = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const rows_ = yield* Store.importedModels(sql).pipe(
      Effect.mapError((e) => refuse("The imported models in this backup can't be read: %v", e))
    )
    const out: Array<ModelSource> = []
    for (const row of rows_) {
      const r = decodeModel(row.definition)
      if ("error" in r) return yield* refuse("The imported model %q in this backup can't be read: %v", row.id, r.error)
      const m = r.model
      if (m.id !== row.id) {
        return yield* refuse("The imported model %q in this backup has a definition for %q.", row.id, m.id)
      }
      const problem = validateModel(m, NAMES_HERE)
      if (problem !== undefined) {
        return yield* refuse("The imported model %q in this backup is not valid: %v", row.id, problem)
      }
      for (const v of m.variants) {
        for (const a of v.artifacts) {
          if (a.source.kind === "local") out.push({ model: m.id, kind: "reads this path", where: a.source.path })
          else if (a.source.kind === "url") out.push({ model: m.id, kind: "downloads from", where: a.source.url })
        }
      }
    }
    return out
  })

const fillCounts = (sql: SqlClient.SqlClient, rep: Report) =>
  Effect.gen(function* () {
    const keys = yield* Store.listAPIKeys(sql).pipe(
      Effect.mapError((e) => refuse("The API keys in this backup can't be read: %v", e))
    )
    const now = Date.now()
    for (const k of keys) {
      rep.keys.total++
      if (k.revokedAt !== undefined && k.revokedAt !== null) rep.keys.revoked++
      else if (Store.keyActive(k, now)) rep.keys.active++
      else rep.keys.expired++
    }
    rep.users = yield* count(sql, `SELECT COUNT(*) FROM auth_users`)
  })

/** Says plainly who could reach an address, for the report. */
export const reach = (host: string): string => {
  const bare = host.trim().replace(/^\[/, "").replace(/\]$/, "")
  return backendHost(host) === bare ? "this computer only" : "other computers too"
}

/** Stored settings that change who can reach this root, or where it reaches. */
const exposureSettings = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const r = yield* rows(
      sql,
      `SELECT key, value FROM settings WHERE key LIKE 'imports.%' OR key LIKE 'gateway.%' OR (key = ? AND value <> '')
       ORDER BY key`,
      [WEB_SEARCH_KEY]
    )
    const settings = r.map((x): Setting => ({ name: text(x[0]), value: text(x[1]) }))
    const search = yield* rows(sql, `SELECT key FROM settings WHERE key IN (?, ?) AND value <> ''`, [
      WEB_SEARCH_OTHER_KEY,
      WEB_SEARCH_SECRET_KEY
    ])
    if (search.length > 0) {
      const keyed = search.some((x) => text(x[0]) === WEB_SEARCH_SECRET_KEY)
      settings.push({ name: "web-search.service", value: `not SearXNG${keyed ? ", sent a key" : ""}` })
    }
    // Only a person's own chats ask these, but what a file says is asked from this computer.
    const servers = (yield* hasTools(sql))
      ? yield* rows(sql, `SELECT address, own_network, secret <> '' FROM tool_servers ORDER BY address`)
      : []
    for (const [address, own, secret] of servers) {
      const where = Number(own) === 1 ? "on this network" : "on the internet"
      settings.push({
        name: `tool server ${where}${Number(secret) === 1 ? ", sent a secret" : ""}`,
        value: bounded(text(address), 200)
      })
    }
    return settings
  })
