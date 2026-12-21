// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `backup` and `restore` (cmd/localbase/backup.go): write a root's settings to one private file, and
 * restore them from one, after a report a person reads before anything changes.
 */
import { Effect } from "effect"
import { resolve as absPath } from "node:path"
import { HF_PROFILE_ID } from "../acquire/profiles.ts"
import * as audit from "../audit/audit.ts"
import {
  AGAINST_GONE,
  AGAINST_NEW,
  type CatalogEntry,
  create,
  type Done,
  type DownloadCredential,
  type Grant,
  type IssuerLine,
  type KeyChange,
  type Line,
  lineText,
  type Manifest,
  ownSettingText,
  type Report,
  type Result,
  type SignIn,
  stage,
  undo
} from "../backup/backup.ts"
import { marshalManifestCompact } from "../backup/manifest.ts"
import { inputf, type Ctx } from "../cli/cli.ts"
import * as lease from "../lease/lease.ts"
import { bytesText } from "../memory/gib.ts"
import { goStruct, rawJSON } from "../obs/json.ts"
import * as root from "../root/root.ts"
import { portListening } from "../runtime/ports.ts"
import { printable as termPrintable, printableASCII } from "../termsafe/termsafe.ts"
import { Version } from "../version/version.ts"
import type { Cmd } from "./common.ts"
import { commandError } from "./errors.ts"
import { readLine, stdinIsTerminal } from "./prompt.ts"

export const backupCommand = (): Cmd => ({
  name: "backup",
  summary: "Write this root's settings to one private file",
  options: [
    {
      name: "output",
      value: "<file>",
      help: "Where to write it (default: beside the root, in a private directory)"
    },
    {
      name: "exclude-secrets",
      bool: true,
      help: "Leave out tokens, client secrets, the SMTP password and download credentials"
    },
    { name: "dry-run", bool: true, help: "Say what it would hold, and write nothing" }
  ],
  examples: [
    "local-base backup",
    "local-base backup --dry-run",
    "local-base backup --exclude-secrets --output ~/local-base.lbbackup"
  ],
  run: runBackup
})

export const restoreCommand = (): Cmd => ({
  name: "restore",
  summary: "Restore this root's settings from a backup you made",
  usage: "<file>",
  maxArgs: 1,
  options: [
    {
      name: "dry-run",
      bool: true,
      help: "Check the file and print its report, and change nothing. The report doesn't show everything a file can change"
    },
    {
      name: "replace",
      bool: true,
      help: "Replace the settings of a root that has data. Its models stay, and its old files are kept"
    },
    {
      name: "bring-back-key",
      value: "<id>",
      repeatable: true,
      help: "Take this backup's version of a key the report says is held back, stays out, or stays as it is on this root"
    },
    { name: "yes", alias: "y", bool: true, help: "Do not ask" },
    { name: "undo", bool: true, help: "Put back a root that a restore left unfinished" },
    {
      name: "port-probe",
      bool: true,
      help: "Connect to the restored ports to see which are in use (on by default; --no-port-probe skips it)"
    }
  ],
  examples: [
    "local-base --root ~/restored restore --dry-run backup.lbbackup",
    "local-base --root ~/restored restore backup.lbbackup"
  ],
  run: runRestore
})

/**
 * Says on stderr what an interruption left, as Go's commands return it. The run still ends interrupted,
 * which main.ts turns into the exit an interrupted command has.
 */
const saysWhenInterrupted =
  (c: Ctx, message: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.onInterrupt(effect, () =>
      Effect.sync(() => {
        c.stderr.write(message + "\n")
      })
    )

const runBackup = (c: Ctx) =>
  Effect.gen(function* () {
    const r = yield* root.open(yield* root.resolve(c.global.root))
    const res = yield* lease
      .withOperation(
        r.dir,
        "backup",
        create({
          root: r,
          output: c.string("output"),
          excludeSecrets: c.bool("exclude-secrets"),
          dryRun: c.bool("dry-run"),
          version: Version,
          now: new Date()
        })
      )
      .pipe(saysWhenInterrupted(c, "Interrupted. Nothing was kept, and its working files are gone."))
    // On stderr, so it is seen even when the output goes somewhere else.
    c.error`${res.warning}`
    for (const caution of res.cautions) c.error`${caution}`
    if (res.dryRun) c.info`Dry run: nothing was written. It would go to ${res.output}.`
    else c.info`Wrote ${res.output} (${bytesText(res.bytes)}), private to you.`
    printManifest(c, res.manifest)
    if (!res.dryRun) {
      c.info`To restore it: local-base --root <directory> restore ${res.output}`
      yield* audit.make(r).backupCreated(res.manifest.secretNames.length > 0, res.bytes)
    }
    return resultJSON(res)
  })

/** backup.Result as Go writes it. */
const resultJSON = (res: Result) => {
  const out: Record<string, unknown> = {}
  if (res.output !== "") out["output"] = res.output
  if (res.bytes !== 0) out["bytes"] = res.bytes
  if (res.dryRun) out["dryRun"] = true
  out["warning"] = res.warning
  if (res.cautions.length > 0) out["cautions"] = res.cautions
  out["manifest"] = rawJSON(marshalManifestCompact(res.manifest))
  return goStruct(out)
}

export const printManifest = (c: Ctx, m: Manifest): void => {
  c.info`Holds:`
  for (const f of m.files) c.info`  ${f.path} (${bytesText(f.size)})`
  if (m.secretsRemoved.length > 0) {
    c.info`Secrets left out, and the command that puts each back:`
    for (const s of m.secretsRemoved) c.info`  ${s.name}: ${s.restore}`
  }
  if (m.notIncluded.length > 0) {
    c.info`Not included:`
    for (const n of m.notIncluded) {
      const why = n.unknown ? "unknown. " + n.why : n.why
      c.info`  ${n.what} (${bytesText(n.bytes)}): ${why}`
    }
  }
  if (m.rowsLeftOut.length > 0) c.info`Rows left out: ${m.rowsLeftOut.join(", ")}`
  printIssuers(c, m.issuers)
  const n = m.unbound.Emails + m.unbound.Domains + m.unbound.Invitations
  if (n > 0) c.info`${n} email bindings and invitations name no sign-in provider.`
}

/**
 * How many people a role lists before saying how many more. Those new to this root come first, so this
 * can't bury them, and --json has them all.
 */
export const MAX_GRANT_LINES = 50

/**
 * Lists keys by the id that identifies them and the name a person gave them. Past the cap it says how many
 * more, as the list of who has a role does.
 */
const printKeys = (c: Ctx, heading: string, how: string, keys: ReadonlyArray<KeyChange>): void => {
  if (keys.length === 0) return
  c.info`${heading}`
  for (const k of keys.slice(0, MAX_GRANT_LINES)) {
    let line = "  " + k.id + " (" + k.name + ")"
    if (k.why !== "") line += ": " + k.why
    c.info`${line}`
  }
  const hidden = keys.length - MAX_GRANT_LINES
  if (hidden > 0) c.info`  and ${hidden} more. All of them: restore --dry-run --json`
  if (how !== "") c.info`${how}`
}

/**
 * The shape of an id that's safe to offer for pasting into a shell. An id comes from the file, so a line
 * made to be copied can't carry one a shell would act on, or take for an option.
 */
const PLAIN_KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/

/** A key's flag ready to copy, or the form to fill in if its id isn't safe to paste. */
export const bringBackFlag = (id: string): string =>
  PLAIN_KEY_ID.test(id) ? "--bring-back-key " + id : "--bring-back-key <id>"

/**
 * Gives each key its own line to bring it back, so that a key comes back because someone picked it. One
 * line for all of them would bring back whatever a file planted among them.
 */
const printHeldBack = (c: Ctx, keys: ReadonlyArray<KeyChange>): void => {
  if (keys.length === 0) return
  c.info`Keys held back, because they can do more than make requests. Bring back only one you recognise:`
  for (const k of keys.slice(0, MAX_GRANT_LINES)) {
    c.info`  ${k.id} (${k.name}): ${k.why}`
    c.info`    To bring it back: ${bringBackFlag(k.id)}`
  }
  const hidden = keys.length - MAX_GRANT_LINES
  if (hidden > 0) c.info`  and ${hidden} more. All of them: restore --dry-run --json`
}

/** Makes a path one word in a line made to be pasted, whatever it holds. */
export const shellQuoted = (s: string): string => "'" + s.replaceAll("'", `'\\''`) + "'"

/** Says who each sign-in provider's bindings cover. They decide who gets which role. */
const printIssuers = (c: Ctx, lines: ReadonlyArray<IssuerLine>): void => {
  if (lines.length === 0) return
  c.info`Who gets a role, by sign-in provider:`
  for (const l of lines) {
    const state = l.active ? "active" : "inactive until this provider is added back"
    c.info`  ${l.issuer}: ${l.bindings} role bindings, ${l.invitations} invitations, ${state}`
  }
}

const NEED_YES = "restore replaces settings. Re-run with --yes to confirm."
const RESTORE_INTERRUPTED = "Interrupted. Nothing was changed, and its working files are gone."

const runRestore = (c: Ctx) =>
  Effect.gen(function* () {
    const target = yield* root.resolve(c.global.root)
    if (c.bool("undo")) {
      yield* undo(target)
      c.info`The unfinished restore on ${target} was undone.`
      return { undone: true }
    }
    if (c.args.length !== 1) return yield* inputf("restore needs the backup file: local-base restore <file>")
    const file = c.args[0] ?? ""
    return yield* Effect.acquireUseRelease(
      stage(file, target, c.bool("replace"), c.strings("bring-back-key")).pipe(
        saysWhenInterrupted(c, RESTORE_INTERRUPTED)
      ),
      (s) =>
        Effect.gen(function* () {
          const rep = s.report
          const probe = c.optBool("port-probe")
          if (probe === false) {
            rep.cautions.push(
              `Ports were not checked. These settings name [${rep.ports.join(" ")}], so make sure they are free before starting this root.`
            )
          } else {
            for (const port of rep.ports) {
              if (yield* portListening(port)) {
                rep.cautions.push(
                  `Something already uses port ${port}, which these settings name. Choose free ports before starting this root: local-base --root '${rep.target}' config apply --file <file>`
                )
              }
            }
          }
          printRestoreReport(c, rep)
          if (c.bool("dry-run")) {
            c.info`Dry run: nothing was changed. A real restore would proceed.`
            return { dryRun: true, report: reportJSON(rep) }
          }
          if (!c.bool("yes")) {
            if (c.global.json || c.global.nonInteractive || !stdinIsTerminal()) return yield* inputf(NEED_YES)
            c.stderr.write("Continue? [y/N] ")
            // An interrupt at this question still ends the run and removes the working files.
            const { line, eof } = yield* readLine.pipe(saysWhenInterrupted(c, RESTORE_INTERRUPTED))
            if (eof && line === "") return yield* inputf(NEED_YES)
            const v = line.trim().toLowerCase()
            if (v !== "y" && v !== "yes") return yield* commandError("Stopped. Nothing was changed.")
          }
          // Go traps SIGINT and SIGTERM for the whole run and never hands that context to Commit:
          // once the answer is yes, a signal does not stop the restore. An interrupt here would leave
          // a half-applied root with its journal, since commitStaged rolls back only on failure.
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const done = yield* s.commit()
              const opened = yield* Effect.option(root.open(rep.target))
              if (opened._tag === "Some") {
                yield* audit.make(opened.value).backupRestored({
                  secretsIncluded: rep.manifest.secretNames.length > 0,
                  revocationsKept: rep.revocationsKept,
                  keysKept: rep.keysKept.length,
                  keysLeftOut: rep.keysLeftOut.length,
                  keysHeldBack: rep.keysHeldBack.length,
                  keysBroughtBack: rep.keysBroughtBack.map((k) => k.id)
                })
              }
              printRestoreNext(c, rep, done)
              return { report: reportJSON(rep), beforeDir: done.beforeDir }
            })
          )
        }),
      (s) => Effect.sync(() => s.discard())
    )
  })

// The report as Go's json.Marshal writes it: structs in field order, and the fields Go tags omitempty
// left out when empty. Program.command is an array Go always writes; PutBack.command is the string it
// leaves out.
const OMIT_EMPTY = new Set([
  "why",
  "secretsUnlisted",
  "putBack",
  "catalog",
  "downloadCredentials",
  "rolesGone",
  "unboundNote",
  "returningBindings",
  "named",
  "thisRoot",
  "against",
  "goes",
  "ifPolicyRemoved",
  "origin",
  "mail",
  "thisRootUnreadable",
  "default",
  "changes",
  "headers",
  "files",
  "wasSource",
  "wasRevision"
])

const isEmpty = (v: unknown): boolean =>
  v === undefined || v === "" || v === false || v === 0 || (Array.isArray(v) && v.length === 0)

const asStruct = (v: unknown): unknown => {
  if (v === undefined || v === null) return null
  if (Array.isArray(v)) return v.map(asStruct)
  if (typeof v !== "object") return v
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v)) {
    if (OMIT_EMPTY.has(k) && isEmpty(x)) continue
    if (k === "command" && x === "") continue
    out[k] = asStruct(x)
  }
  return goStruct(out)
}

/** The report for --json, as it is: only what a terminal shows is made printable. */
export const reportJSON = (rep: Report): unknown => {
  const out = asStruct({ ...rep, manifest: undefined })
  if (typeof out !== "object" || out === null) return out
  return goStruct(
    Object.fromEntries(
      Object.entries(out).map(([k, v]) => [k, k === "manifest" ? rawJSON(marshalManifestCompact(rep.manifest)) : v])
    )
  )
}

/**
 * A copy of the report that's safe to show on a terminal. Every string in it, wherever it came from, has
 * been through printableASCII, because a person judges what's in this report by eye, and a letter from
 * another alphabet can make one address or program look like another. Only a field Go tags
 * report:"letters" (a key's name, a role, the target and the cautions), which is a name a person gave or
 * the path they typed, keeps its letters, through printable. The report itself stays as it is for --json.
 * Go walks the struct by reflection; here each type has its copy, and the types make a new field show.
 */
export const printableReport = (rep: Report): Report => {
  const a = (s: string): string => printableASCII(s)
  const all = (xs: ReadonlyArray<string>): Array<string> => xs.map(a)
  const line = (l: Line): Line => ({
    value: a(l.value),
    named: a(l.named),
    thisRoot: a(l.thisRoot),
    against: a(l.against)
  })
  const key = (k: KeyChange): KeyChange => ({ id: a(k.id), name: termPrintable(k.name), why: a(k.why) })
  const keys = (ks: ReadonlyArray<KeyChange>): Array<KeyChange> => ks.map(key)
  const grant = (g: Grant): Grant => ({
    role: termPrintable(g.role),
    gives: line(g.gives),
    default: g.default,
    who: g.who.map(line)
  })
  const issuer = (l: IssuerLine): IssuerLine => ({ ...l, issuer: a(l.issuer) })
  const m = rep.manifest
  const manifest: Manifest = {
    ...m,
    format: a(m.format),
    createdAt: a(m.createdAt),
    version: a(m.version),
    secrets: a(m.secrets),
    secretNames: all(m.secretNames),
    secretsRemoved: m.secretsRemoved.map((r) => ({
      ...r,
      kind: a(r.kind),
      id: a(r.id),
      name: a(r.name),
      restore: a(r.restore)
    })),
    files: m.files.map((f) => ({ ...f, path: a(f.path), sha256: a(f.sha256) })),
    notIncluded: m.notIncluded.map((n) => ({ ...n, what: a(n.what), why: a(n.why) })),
    rowsLeftOut: all(m.rowsLeftOut),
    modelsToInstall: all(m.modelsToInstall),
    issuers: m.issuers.map(issuer),
    restoreRules: all(m.restoreRules)
  }
  const s = rep.signIn
  return {
    ...rep,
    target: termPrintable(rep.target),
    manifest,
    secrets: all(rep.secrets),
    secretsUnlisted: all(rep.secretsUnlisted),
    putBack: rep.putBack.map((p) => ({ name: a(p.name), command: a(p.command) })),
    catalog: rep.catalog.map((e) => ({
      ...e,
      model: a(e.model),
      changes: all(e.changes),
      source: a(e.source),
      revision: a(e.revision),
      wasSource: a(e.wasSource),
      wasRevision: a(e.wasRevision),
      files: e.files.map((f) => ({ file: a(f.file), from: a(f.from) }))
    })),
    downloadCredentials: rep.downloadCredentials.map((d) => ({
      id: a(d.id),
      headers: all(d.headers),
      origins: all(d.origins)
    })),
    rules: all(rep.rules),
    programs: rep.programs.map((p) => ({ backend: a(p.backend), command: all(p.command), exists: p.exists })),
    modelSources: rep.modelSources.map((x) => ({ model: a(x.model), kind: a(x.kind), where: a(x.where) })),
    settings: rep.settings.map((x) => ({ name: a(x.name), value: a(x.value) })),
    ownSettings: rep.ownSettings.map((x) => ({
      ...x,
      setting: a(x.setting),
      value: a(x.value),
      thisRoot: a(x.thisRoot)
    })),
    signInProviders: all(rep.signInProviders),
    signIn:
      s === undefined
        ? undefined
        : {
            who: s.who.map(line),
            goes: s.goes.map(line),
            everyone: line(s.everyone),
            ifPolicyRemoved: a(s.ifPolicyRemoved),
            origin: s.origin === undefined ? undefined : line(s.origin),
            mail: s.mail === undefined ? undefined : line(s.mail)
          },
    grants: rep.grants.map(grant),
    rolesGone: rep.rolesGone.map(grant),
    keys: { ...rep.keys },
    ports: [...rep.ports],
    issuers: rep.issuers.map(issuer),
    unboundNote: a(rep.unboundNote),
    returningBindings: rep.returningBindings.map(issuer),
    keysKept: keys(rep.keysKept),
    keysLeftOut: keys(rep.keysLeftOut),
    keysBroughtBack: keys(rep.keysBroughtBack),
    keysLost: keys(rep.keysLost),
    keysActive: keys(rep.keysActive),
    keysHeldBack: keys(rep.keysHeldBack),
    cautions: rep.cautions.map((x) => termPrintable(x))
  }
}

/** How many catalog entries a report lists before it counts the rest. */
export const CATALOG_SHOWN = 25
/** How many entries that change where something downloads from a report lists. */
export const CATALOG_DOWNLOADS_SHOWN = 50
/** How many of an entry's files from elsewhere a report lists. */
export const CATALOG_FILES_SHOWN = 5

/**
 * Says what the backup's catalog.d will make this root trust, before anything is changed. Entries that
 * change where something downloads from come first, and the rest are only listed after them.
 */
export const printCatalog = (c: Ctx, entries: ReadonlyArray<CatalogEntry>): void => {
  if (entries.length === 0) return
  const downloads = entries.filter((e) => e.changesDownloads)
  const rest = entries.filter((e) => !e.changesDownloads)
  c.info`Catalog entries in it, which this root will trust as its own:`
  for (const [i, e] of downloads.entries()) {
    if (i === CATALOG_DOWNLOADS_SHOWN) {
      c.info`  and ${downloads.length - CATALOG_DOWNLOADS_SHOWN} more that change where models download from: run this with --json to see them all.`
      break
    }
    printCatalogEntry(c, e)
  }
  for (const [i, e] of rest.entries()) {
    if (i === CATALOG_SHOWN) {
      c.info`  and ${rest.length - CATALOG_SHOWN} more: run this with --json to see them all.`
      break
    }
    printCatalogEntry(c, e)
  }
}

const printCatalogEntry = (c: Ctx, e: CatalogEntry): void => {
  if (e.new) c.info`  ${e.model}: new, downloads from ${e.source} at ${e.revision}`
  else if (e.wasSource !== "" || e.wasRevision !== "") {
    c.info`  ${e.model}: changes ${e.changes.join(", ")} of the built-in entry, and downloads from ${e.source} at ${e.revision} instead of ${e.wasSource} at ${e.wasRevision}`
  } else {
    c.info`  ${e.model}: changes ${e.changes.join(", ")} of the built-in entry, and downloads from ${e.source} at ${e.revision}`
  }
  for (const [i, f] of e.files.entries()) {
    if (i === CATALOG_FILES_SHOWN) {
      c.info`    and ${e.files.length - CATALOG_FILES_SHOWN} more files from elsewhere: run this with --json to see them all.`
      break
    }
    c.info`    ${f.file} comes from ${f.from}`
  }
}

/**
 * Says where each download credential will be sent, by header name, never value. The huggingface profile
 * also sends the Hugging Face token.
 */
export const printDownloads = (c: Ctx, credentials: ReadonlyArray<DownloadCredential>): void => {
  if (credentials.length === 0) return
  c.info`Download credentials in it, and where each is sent:`
  for (const [i, d] of credentials.entries()) {
    if (i === CATALOG_SHOWN) {
      c.info`  and ${credentials.length - CATALOG_SHOWN} more: run this with --json to see them all.`
      return
    }
    const origins = d.origins.join(", ")
    const headers = d.headers.join(", ")
    if (d.id === HF_PROFILE_ID && d.headers.length === 0) c.info`  huggingface: the Hugging Face token to ${origins}`
    else if (d.id === HF_PROFILE_ID) c.info`  huggingface: the Hugging Face token and ${headers} to ${origins}`
    else c.info`  ${d.id}: ${headers} to ${origins}`
  }
}

export const printRestoreReport = (c: Ctx, report: Report): void => {
  const rep = printableReport(report)
  if (rep.newRoot) c.info`This makes a new root at ${rep.target}.`
  else c.info`This replaces the settings of ${rep.target}. Its models stay, and its old files are kept.`
  const m = rep.manifest
  let keys = `${rep.keys.active} active, ${rep.keys.revoked} revoked`
  if (rep.keys.expired > 0) keys += `, ${rep.keys.expired} expired`
  c.info`The backup was made ${m.createdAt} by version ${m.version}. It holds ${rep.keys.total} API keys (${keys}) and ${rep.users} users.`
  // What it holds, as read from it. Its own list is only compared.
  if (rep.secrets.length > 0) c.info`Secrets in it: ${rep.secrets.join(", ")}.`
  else c.info`It holds no secrets.`
  if (rep.secretsUnlisted.length > 0) {
    c.info`Its own list of secrets leaves out ${rep.secretsUnlisted.join(", ")}, so it may have been changed after it was made.`
  }
  printCatalog(c, rep.catalog)
  printDownloads(c, rep.downloadCredentials)
  for (const rule of rep.rules) c.info`${rule}`
  if (rep.revocationsKept > 0) c.info`${rep.revocationsKept} keys revoked on this root stay revoked.`
  printKeys(c, "API keys in this backup that would work:", "", rep.keysActive)
  printHeldBack(c, rep.keysHeldBack)
  printKeys(
    c,
    "Keys changed since this backup stay as they are on this root:",
    "  To take this backup's version of one: --bring-back-key <id>",
    rep.keysKept
  )
  printKeys(
    c,
    "Keys in this backup that this root doesn't have stay out:",
    "  To bring one back: --bring-back-key <id>",
    rep.keysLeftOut
  )
  printKeys(
    c,
    "Keys going back to what this backup holds, because you named them:",
    "  This backup's secret for each of these will work. The secret each has now will stop working.",
    rep.keysBroughtBack
  )
  printKeys(c, "Keys made since this backup would stop working:", "", rep.keysLost)
  if (rep.returningUsers > 0) c.info`${rep.returningUsers} users this root has removed would come back.`
  if (rep.userStatusesKept > 0) c.info`${rep.userStatusesKept} users removed or disabled on this root stay that way.`
  if (rep.usersGoingBackToAnOlderStatus > 0) {
    c.info`${rep.usersGoingBackToAnOlderStatus} users would go back to the status they had when this backup was made.`
  }
  if (rep.programs.length > 0) {
    c.info`These commands run as you when their model loads:`
    for (const p of rep.programs) {
      let line = "  " + p.backend + ": " + p.command.join(" ")
      if (!p.exists) line += " (not on this computer)"
      c.info`${line}`
    }
  }
  if (rep.modelSources.length > 0) {
    c.info`Imported models that reach outside the catalog:`
    for (const s of rep.modelSources) c.info`  ${s.model} ${s.kind} ${s.where}`
  }
  printSignIn(c, rep.signIn)
  printIssuers(c, rep.issuers)
  printGrants(c, rep.grants, rep.rolesGone)
  if (rep.unboundNote !== "") c.info`${rep.unboundNote}`
  for (const l of rep.returningBindings) {
    c.info`Role bindings this root no longer has would come back: ${l.issuer}: ${l.bindings}.`
  }
  if (rep.settings.length > 0) {
    c.info`Settings that change who can reach it, or where it reaches:`
    for (const setting of rep.settings) c.info`  ${setting.name}: ${setting.value}`
  }
  printOwnSettings(c, rep)
  for (const caution of rep.cautions) c.error`${caution}`
}

/**
 * Says what the root would do by itself, a line for each, whatever their values, since a line left out
 * would read as safe.
 */
export const printOwnSettings = (c: Ctx, rep: Report): void => {
  if (rep.ownSettings.length === 0) return
  c.info`What this root does by itself:`
  for (const s of rep.ownSettings) c.info`  ${ownSettingText(s, rep.newRoot)}`
}

/**
 * Says who could sign in and what they'd get. The line about what everyone gets is always there, because
 * a missing one would read as safe.
 */
export const printSignIn = (c: Ctx, s: SignIn | undefined): void => {
  if (s === undefined) return
  if (s.who.length > 0) {
    c.info`Who can sign in:`
    for (const l of s.who) c.info`  ${lineText(l, "has")}`
  } else {
    c.info`Sign-in: on this computer only, until a provider is added.`
  }
  for (const l of s.goes) c.info`No longer able to sign in: ${l.value} (this root names it ${l.named})`
  const everyone = {
    ...s.everyone,
    value: s.everyone.value === "" ? "nothing, unless a role gives it" : s.everyone.value
  }
  c.info`Everyone who signs in through a provider gets: ${lineText(everyone, "gives")}`
  if (s.ifPolicyRemoved !== "") {
    c.info`If the access policy is removed, everyone who signs in through a provider gets: ${s.ifPolicyRemoved}`
  }
  if (s.origin !== undefined) c.info`Address people sign in at: ${lineText(s.origin, "has")}`
  if (s.mail !== undefined) c.info`Mail server, which can read sign-in links: ${lineText(s.mail, "has")}`
}

/** Says what each role gives and who has it, by name. Roles the root would lose come first. */
export const printGrants = (c: Ctx, grants: ReadonlyArray<Grant>, gone: ReadonlyArray<Grant>): void => {
  if (grants.length + gone.length === 0) return
  c.info`What each role gives, and who has it:`
  for (const g of gone) {
    const gives = g.gives.value === "" ? "nothing" : g.gives.value
    c.info`  No longer a role here: ${g.role} (this root gives ${gives})`
    printWho(c, g.who)
  }
  for (const g of grants) {
    const gives = { ...g.gives, value: g.gives.value === "" ? "nothing" : g.gives.value }
    let line = lineText(gives, "gives")
    if (g.default) line += " (everyone who signs in through a provider has this)"
    c.info`  ${g.role}: ${line}`
    if (g.who.length === 0 && g.default) c.info`    nobody else`
    else if (g.who.length === 0) c.info`    nobody`
    printWho(c, g.who)
  }
}

/** Lists who has a role, up to the cap, and says how many it didn't print and what's changing for them. */
const printWho = (c: Ctx, who: ReadonlyArray<Line>): void => {
  for (const l of who.slice(0, MAX_GRANT_LINES)) {
    if (l.against === AGAINST_GONE) {
      c.info`    no longer has this role: ${l.value}`
      continue
    }
    c.info`    ${lineText(l, "has")}`
  }
  const hidden = who.slice(MAX_GRANT_LINES)
  if (hidden.length === 0) return
  const newOnes = hidden.filter((l) => l.against === AGAINST_NEW).length
  const leaving = hidden.filter((l) => l.against === AGAINST_GONE).length
  let more = `and ${hidden.length} more`
  if (newOnes > 0) more += `, ${newOnes} of them new`
  if (leaving > 0) more += `, ${leaving} of them losing this role`
  c.info`    ${more}. All of them: restore --dry-run --json`
}

/** The file this restore was given, as a word to paste from any folder. */
export const backupArgument = (c: Ctx): string => {
  const file = c.args[0]
  if (file === undefined) return "<this backup>"
  return shellQuoted(termPrintable(absPath(file)))
}

export const printRestoreNext = (c: Ctx, report: Report, done: Done): void => {
  const rep = printableReport(report)
  const flag = "local-base --root " + shellQuoted(rep.target)
  c.info`Restored to ${rep.target}. Nothing was started.`
  c.info`Next:`
  c.info`  Start it: ${flag} start`
  if (rep.keysHeldBack.length > 0) {
    const first = rep.keysHeldBack[0]
    const name =
      rep.keysHeldBack.length === 1 && first !== undefined ? bringBackFlag(first.id) : "--bring-back-key <id>"
    c.info`  A key held back can still come back from this backup: ${flag} restore --replace ${name} ${backupArgument(c)}`
  }
  if (rep.signInProviders.length === 0) {
    c.info`  Everyone must sign in again. For a sign-in link: ${flag} access login-link`
  } else {
    c.info`  Everyone must sign in again.`
  }
  if (rep.manifest.modelsToInstall.length > 0) {
    c.info`  Install any of these it doesn't have: ${rep.manifest.modelsToInstall.join(", ")}`
    c.info`    ${flag} models install <id>`
  }
  // Never the file's own command: one built here, from fields it checked, or none.
  for (const p of rep.putBack) {
    if (p.command === "") {
      c.info`  Put back ${p.name} by hand: this file doesn't say how in a way this version can check.`
    } else {
      c.info`  Put back ${p.name}: ${p.command}`
    }
  }
  // Last, so it isn't missed. These files hold secrets.
  if (done.beforeDir !== "") {
    const before = termPrintable(done.beforeDir)
    c.info`The old files are in ${before}. They hold secrets. When you no longer need them: rm -rf ${shellQuoted(before)}`
  }
}
