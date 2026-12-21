// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Checking everything a backup holds, with the validators the gateway uses, and writing the staged
 * database's fixes. It is the staged copy, and nothing else is touched (internal/backup/restore_validate.go).
 */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import * as fs from "node:fs"
import { basename, join, posix } from "node:path"
import { loadProfiles } from "../acquire/profiles.ts"
import { loadAccess } from "../auth/access.ts"
import { loadEmail } from "../auth/email.ts"
import { normalizePolicy } from "../auth/policy.ts"
import { loadPolicy } from "../auth/policyStore.ts"
import * as backends from "../backends/backends.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { loadRoot as loadCatalogRoot } from "../catalog/feed.ts"
import { keepFormerSelections, validateModels } from "../conf/conf.ts"
import * as J from "../models/gojson.ts"
import { modelCodec, validate as validateModel } from "../models/model.ts"
import { backendHost } from "../runtime/plan.ts"
import * as Store from "../store/store.ts"
import { path as voicePath } from "../voices/voices.ts"
import { count, exec, rows, tableExists, text } from "./db.ts"
import { BackupError, failure, messageOf, Refused, refuse } from "./errors.ts"
import { compareGrants, GRANTS_CHANGED_CAUTION, GRANTS_UNKNOWN_CAUTION, liveGrants, readGrants } from "./grants.ts"
import { bindingsOf, checkBindingRows, unboundNote } from "./issuers.ts"
import { backendProblem, describe, FORMER_LOG } from "./layout.ts"
import type { Manifest } from "./manifest.ts"
import { OWN_SETTINGS, backupOwnSettings, liveOwnSettings, ownSettingsReport } from "./ownSettings.ts"
import { putBack } from "./putback.ts"
import { catalogEntries, downloadCredentials } from "./reports.ts"
import { activeKeys, compareWithTarget, holdBackKeys, sortKeys } from "./restoreCompare.ts"
import { checkDatabase, ModeStayedError, settleJournalMode } from "./restoreDatabase.ts"
import type { TargetState } from "./restoreTarget.ts"
import { dropRows, readSecrets } from "./secrets.ts"
import { liveSignIn, readSignIn, signInReport, type SignInValues } from "./signin.ts"
import { emptyReport, manifestToShow, type ModelSource, type Program, type Report, type Setting } from "./report.ts"

const FORMER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * validate checks everything else, with the validators the gateway uses, and writes the staged database's
 * fixes. It is the staged copy, and nothing else is touched.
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
      Store.open(dbPath).pipe(Effect.mapError((e) => refuse("The database can't be used: %v", e))),
      (s) => Effect.ignore(s.close)
    )
    return yield* validateOpen(st.sql, dir, dbPath, target, m, state, bringBack)
  }).pipe(Effect.scoped, Effect.withSpan("backup.validate"))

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
    const loaded = yield* Effect.result(Store.loadConfig(sql))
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
    if (cfg !== undefined) {
      rep.ports = [cfg.gatewayPort, cfg.port, cfg.sttPort]
      // A backend has no authentication, so it only ever listens on loopback, whatever its stored host
      // says. The report says where it will listen, not what is stored.
      rep.settings.push(
        { name: "gateway, reachable from " + reach(cfg.gatewayHost), value: `${cfg.gatewayHost}:${cfg.gatewayPort}` },
        { name: "chat backend, reachable from this computer only", value: `${backendHost(cfg.host)}:${cfg.port}` },
        {
          name: "speech backend, reachable from this computer only",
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
    for (const list of [rep.keysKept, rep.keysLeftOut, rep.keysBroughtBack, rep.keysLost, rep.keysHeldBack]) {
      sortKeys(list)
    }
    if (!compared) rep.keysActive = yield* activeKeys(sql)
    // What it holds, read the way a backup reads a root, once each file has passed its own check. A file can
    // say anything about itself.
    const held = yield* readSecrets(dir, dbPath, false, state.opts).pipe(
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
      names = fs.readdirSync(backends.dir(dir)).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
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
 * checkCatalog is what opening the root will do, so a root that would refuse every command is caught here.
 * It returns the catalog it loaded, for the report.
 */
const checkCatalog = (dir: string, cfg: Store.Config | undefined) =>
  Effect.gen(function* () {
    let former: string | undefined
    try {
      former = fs.readFileSync(join(dir, ...FORMER_LOG.split("/")), "utf8")
    } catch (e) {
      if (errnoOf(e) !== "ENOENT") return yield* failure(messageOf(e), e)
    }
    if (former !== undefined) {
      for (const line of former.split("\n")) {
        const id = line.trim()
        if (id !== "" && !FORMER_ID.test(id))
          return yield* refuse("%s in this backup is not a list of ids.", FORMER_LOG)
      }
    }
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
    yield* keepFormerSelections(dir, cfg, cat)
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

/** filepath.IsLocal, for a name with no separators in it. */
const isLocal = (name: string): boolean =>
  name !== "" && !name.startsWith("/") && posix.normalize(name) !== ".." && !posix.normalize(name).startsWith("../")

/**
 * checkImported validates rows that the file validators don't reach: a definition is JSON that names files
 * and where they come from.
 */
const checkImported = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const rows_ = yield* Store.importedModels(sql).pipe(
      Effect.mapError((e) => refuse("The imported models in this backup can't be read: %v", e))
    )
    const out: Array<ModelSource> = []
    for (const row of rows_) {
      const r = J.unmarshal(row.definition, modelCodec)
      if (r.err !== undefined)
        return yield* refuse("The imported model %q in this backup can't be read: %v", row.id, r.err)
      const m = r.value
      if (m.id !== row.id) {
        return yield* refuse("The imported model %q in this backup has a definition for %q.", row.id, m.id)
      }
      const problem = validateModel(m)
      if (problem !== undefined) {
        return yield* refuse("The imported model %q in this backup is not valid: %v", row.id, problem)
      }
      for (const v of m.variants) {
        for (const a of v.artifacts) {
          if (!isLocal(a.filename) || /[/\\]/.test(a.filename)) {
            return yield* refuse("The imported model %q in this backup names an unsafe file: %q.", row.id, a.filename)
          }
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
    if (!(yield* tableExists(sql, "auth_users"))) return
    rep.users = yield* count(sql, `SELECT COUNT(*) FROM auth_users`)
  })

/** reach says plainly who could reach an address, for the report. */
export const reach = (host: string): string => {
  const bare = host.trim().replace(/^\[/, "").replace(/\]$/, "")
  return backendHost(host) === bare ? "this computer only" : "other computers too"
}

/** exposureSettings are stored settings that change who can reach this root, or where it reaches. */
const exposureSettings = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    if (!(yield* tableExists(sql, "go_settings"))) return [] as Array<Setting>
    const r = yield* rows(
      sql,
      `SELECT key, value FROM go_settings WHERE key LIKE 'imports.%' OR key LIKE 'gateway.%' ORDER BY key`
    )
    return r.map((x): Setting => ({ name: text(x[0]), value: text(x[1]) }))
  })
