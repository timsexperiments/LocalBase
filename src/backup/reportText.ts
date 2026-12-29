// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a backup holds and what a restore would do, as the lines a person reads and as JSON. */
import { resolve as absPath } from "node:path"
import { HF_PROFILE_ID } from "../acquire/profiles.ts"
import { bytesText } from "../memory/gib.ts"
import { shellQuote } from "../root/root.ts"
import { marshal, omitEmpty, rawJSON, struct } from "../shared/json.ts"
import { isObject } from "../shared/guards.ts"
import { forRoot } from "../secrets/putback.ts"
import { printable, printableASCII } from "../termsafe/termsafe.ts"
import type { Result } from "./backup.ts"
import type { Grant } from "./grants.ts"
import { type IssuerLine, type Manifest, manifestValue } from "./manifest.ts"
import type { Done } from "./journal.ts"
import { ownSettingText } from "./ownSettings.ts"
import type { KeyChange, Report } from "./report.ts"
import type { CatalogEntry, DownloadCredential } from "./reports.ts"
import { AGAINST_GONE, AGAINST_NEW, type Line, lineText, type SignIn } from "./signin.ts"

type Lines = ReadonlyArray<string>

/** A titled block, or nothing when it has no lines. */
const section = (title: string, lines: Lines): Lines => (lines.length === 0 ? [] : [title, ...lines])

/** The first `shown` items, then a line saying how many more there are. */
const capped = <T>(
  items: ReadonlyArray<T>,
  shown: number,
  show: (item: T) => Lines,
  more: (hidden: ReadonlyArray<T>) => string
): Lines => [...items.slice(0, shown).flatMap(show), ...(items.length > shown ? [more(items.slice(shown))] : [])]

/**
 * How many people a role lists before saying how many more. Those new to this root come first, so this
 * can't bury them, and --json has them all.
 */
export const MAX_GRANT_LINES = 50
const CATALOG_SHOWN = 25
const CATALOG_DOWNLOADS_SHOWN = 50
const CATALOG_FILES_SHOWN = 5

/** What a backup of the root at dir holds, and leaves out. */
export const manifestLines = (m: Manifest, dir: string): Lines => {
  const unbound = m.unbound.Emails + m.unbound.Domains + m.unbound.Invitations
  return [
    "Holds:",
    ...m.files.map((f) => `  ${f.path} (${bytesText(f.size)})`),
    ...section(
      "Secrets left out, and the command that puts each back:",
      m.secretsRemoved.map((s) => `  ${s.name}: ${forRoot(s.restore, dir)}`)
    ),
    ...section(
      "Not included:",
      m.notIncluded.map((n) => `  ${n.what} (${bytesText(n.bytes)}): ${n.unknown ? "unknown. " : ""}${n.why}`)
    ),
    ...(m.rowsLeftOut.length > 0 ? [`Rows left out: ${m.rowsLeftOut.join(", ")}`] : []),
    ...issuerLines(m.issuers),
    ...(unbound > 0 ? [`${unbound} email bindings and invitations name no sign-in provider.`] : [])
  ]
}

export const backupJSON = (res: Result, dir: string) => {
  const out: Record<string, unknown> = {}
  if (res.output !== "") out["output"] = res.output
  if (res.bytes !== 0) out["bytes"] = res.bytes
  if (res.dryRun) out["dryRun"] = true
  out["encrypted"] = res.encrypted
  out["warning"] = res.warning
  if (res.cautions.length > 0) out["cautions"] = res.cautions
  const secretsRemoved = res.manifest.secretsRemoved.map((r) => ({ ...r, restore: forRoot(r.restore, dir) }))
  out["manifest"] = rawJSON(marshal(manifestValue({ ...res.manifest, secretsRemoved })))
  return struct(out)
}

const OMITTED_WHEN_EMPTY = [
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
  "wasRevision",
  "command"
]

const withoutEmptyFields = (fields: object) =>
  Object.fromEntries(Object.entries(omitEmpty(fields, ...OMITTED_WHEN_EMPTY)).map(([k, v]) => [k, withoutEmpty(v)]))

const withoutEmpty = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(withoutEmpty)
  return isObject(v) ? struct(withoutEmptyFields(v)) : (v ?? null)
}

/** The report for --json, as it is: only what a terminal shows is made printable. */
export const reportJSON = (rep: Report) =>
  struct({
    ...withoutEmptyFields({
      ...rep,
      putBack: rep.putBack.map((p) => ({ ...p, command: forRoot(p.command, rep.target) }))
    }),
    manifest: rawJSON(marshal(manifestValue(rep.manifest)))
  })

function ascii<T>(value: T): T
function ascii(value: unknown): unknown {
  if (typeof value === "string") return printableASCII(value)
  if (Array.isArray(value)) return value.map((item) => ascii(item))
  if (!isObject(value)) return value
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, ascii(v)]))
}

/**
 * Escapes what a person judges by its letters: a letter from another alphabet can make one address or
 * program look like another. The names a person gave their own things keep their letters.
 */
export const printableReport = (rep: Report): Report => {
  const keys = (ks: ReadonlyArray<KeyChange>) => ks.map((k) => ({ ...ascii(k), name: printable(k.name) }))
  const grants = (gs: ReadonlyArray<Grant>) => gs.map((g) => ({ ...ascii(g), role: printable(g.role) }))
  return {
    ...ascii(rep),
    target: printable(rep.target),
    cautions: rep.cautions.map((x) => printable(x)),
    grants: grants(rep.grants),
    rolesGone: grants(rep.rolesGone),
    keysKept: keys(rep.keysKept),
    keysLeftOut: keys(rep.keysLeftOut),
    keysBroughtBack: keys(rep.keysBroughtBack),
    keysLost: keys(rep.keysLost),
    keysActive: keys(rep.keysActive),
    keysHeldBack: keys(rep.keysHeldBack)
  }
}

const moreKeys = (hidden: ReadonlyArray<KeyChange>) =>
  `  and ${hidden.length} more. All of them: restore --dry-run --json`

const keyLines = (title: string, keys: ReadonlyArray<KeyChange>, how: Lines = []): Lines =>
  section(
    title,
    capped(keys, MAX_GRANT_LINES, (k) => [`  ${k.id} (${k.name})${k.why === "" ? "" : ": " + k.why}`], moreKeys)
  ).concat(keys.length === 0 ? [] : how)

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
const heldBackLines = (keys: ReadonlyArray<KeyChange>): Lines =>
  section(
    "Keys held back, because they can do more than make requests. Bring back only one you recognise:",
    capped(
      keys,
      MAX_GRANT_LINES,
      (k) => [`  ${k.id} (${k.name}): ${k.why}`, `    To bring it back: ${bringBackFlag(k.id)}`],
      moreKeys
    )
  )

/** Who each sign-in provider's bindings cover. They decide who gets which role. */
const issuerLines = (issuers: ReadonlyArray<IssuerLine>): Lines =>
  section(
    "Who gets a role, by sign-in provider:",
    issuers.map((l) => {
      const state = l.active ? "active" : "inactive until this provider is added back"
      return `  ${l.issuer}: ${l.bindings} role bindings, ${l.invitations} invitations, ${state}`
    })
  )

const catalogEntryLines = (e: CatalogEntry): Lines => {
  const source = `downloads from ${e.source} at ${e.revision}`
  const moved = e.wasSource !== "" || e.wasRevision !== "" ? ` instead of ${e.wasSource} at ${e.wasRevision}` : ""
  return [
    e.new
      ? `  ${e.model}: new, ${source}`
      : `  ${e.model}: changes ${e.changes.join(", ")} of the built-in entry, and ${source}${moved}`,
    ...capped(
      e.files,
      CATALOG_FILES_SHOWN,
      (f) => [`    ${f.file} comes from ${f.from}`],
      (hidden) => `    and ${hidden.length} more files from elsewhere: run this with --json to see them all.`
    )
  ]
}

/**
 * What the backup's catalog.d will make this root trust. Entries that change where something downloads
 * from come first, and the rest are only listed after them.
 */
const catalogLines = (entries: ReadonlyArray<CatalogEntry>): Lines =>
  section("Catalog entries in it, which this root will trust as its own:", [
    ...capped(
      entries.filter((e) => e.changesDownloads),
      CATALOG_DOWNLOADS_SHOWN,
      catalogEntryLines,
      (hidden) =>
        `  and ${hidden.length} more that change where models download from: run this with --json to see them all.`
    ),
    ...capped(
      entries.filter((e) => !e.changesDownloads),
      CATALOG_SHOWN,
      catalogEntryLines,
      (hidden) => `  and ${hidden.length} more: run this with --json to see them all.`
    )
  ])

/**
 * Where each download credential will be sent, by header name, never value. The huggingface profile also
 * sends the Hugging Face token.
 */
const downloadLines = (credentials: ReadonlyArray<DownloadCredential>): Lines =>
  section(
    "Download credentials in it, and where each is sent:",
    capped(
      credentials,
      CATALOG_SHOWN,
      (d) => {
        const token = d.id === HF_PROFILE_ID ? ["the Hugging Face token"] : []
        const headers = d.headers.length > 0 ? [d.headers.join(", ")] : []
        return [`  ${d.id}: ${[...token, ...headers].join(" and ")} to ${d.origins.join(", ")}`]
      },
      (hidden) => `  and ${hidden.length} more: run this with --json to see them all.`
    )
  )

/** The report without its cautions, which go to stderr. */
export const reportLines = (report: Report): Lines => {
  const rep = printableReport(report)
  const m = rep.manifest
  const expired = rep.keys.expired > 0 ? `, ${rep.keys.expired} expired` : ""
  const keys = `${rep.keys.active} active, ${rep.keys.revoked} revoked${expired}`
  const counted = (n: number, text: string): Lines => (n > 0 ? [`${n} ${text}`] : [])
  return [
    rep.newRoot
      ? `This makes a new root at ${rep.target}.`
      : `This replaces the settings of ${rep.target}. Its models stay, and its old files are kept.`,
    `The backup was made ${m.createdAt} by version ${m.version}. It holds ${rep.keys.total} API keys (${keys}) and ${rep.users} users.`,
    ...(rep.encrypted ? ["It is encrypted with a password."] : []),
    rep.secrets.length > 0 ? `Secrets in it: ${rep.secrets.join(", ")}.` : `It holds no secrets.`,
    ...(rep.secretsUnlisted.length > 0
      ? [
          `Its own list of secrets leaves out ${rep.secretsUnlisted.join(", ")}, so it may have been changed after it was made.`
        ]
      : []),
    ...section(
      rep.newRoot
        ? "Secrets it leaves out, for you to enter again after the restore:"
        : "Secrets it leaves out. This root's own are replaced too, so you enter these again after the restore:",
      rep.putBack.map((p) => `  ${p.name}`)
    ),
    ...catalogLines(rep.catalog),
    ...downloadLines(rep.downloadCredentials),
    ...rep.rules,
    ...counted(rep.revocationsKept, "keys revoked on this root stay revoked."),
    ...keyLines("API keys in this backup that would work:", rep.keysActive),
    ...heldBackLines(rep.keysHeldBack),
    ...keyLines("Keys changed since this backup stay as they are on this root:", rep.keysKept, [
      "  To take this backup's version of one: --bring-back-key <id>"
    ]),
    ...keyLines("Keys in this backup that this root doesn't have stay out:", rep.keysLeftOut, [
      "  To bring one back: --bring-back-key <id>"
    ]),
    ...keyLines("Keys going back to what this backup holds, because you named them:", rep.keysBroughtBack, [
      "  This backup's secret for each of these will work. The secret each has now will stop working."
    ]),
    ...keyLines("Keys made since this backup would stop working:", rep.keysLost),
    ...counted(rep.returningUsers, "users this root has removed would come back."),
    ...counted(rep.userStatusesKept, "users removed or disabled on this root stay that way."),
    ...counted(
      rep.usersGoingBackToAnOlderStatus,
      "users would go back to the status they had when this backup was made."
    ),
    ...section(
      "Removed and invited again on this root since this backup. They stay as they are on this root, and their old accounts stay out:",
      capped(
        rep.peopleInvitedAgain,
        MAX_GRANT_LINES,
        (p) => [
          `  ${p.email} (${p.status}): ${p.roles.length === 0 ? "no roles" : p.roles.join(", ")}` +
            (p.missing.length === 0 ? "" : `. Loses ${p.missing.join(", ")}, which this backup doesn't have`)
        ],
        (hidden) => `  and ${hidden.length} more: run this with --json to see them all.`
      )
    ),
    ...section(
      "These commands run as you when their model loads:",
      rep.programs.map((p) => `  ${p.backend}: ${p.command.join(" ")}${p.exists ? "" : " (not on this computer)"}`)
    ),
    ...section(
      "Imported models that reach outside the catalog:",
      rep.modelSources.map((s) => `  ${s.model} ${s.kind} ${s.where}`)
    ),
    ...signInLines(rep.signIn),
    ...issuerLines(rep.issuers),
    ...grantLines(rep.grants, rep.rolesGone),
    ...(rep.unboundNote === "" ? [] : [rep.unboundNote]),
    ...rep.returningBindings.map(
      (l) => `Role bindings this root no longer has would come back: ${l.issuer}: ${l.bindings}.`
    ),
    ...section(
      "Settings that change who can reach it, or where it reaches:",
      rep.settings.map((s) => `  ${s.name}: ${s.value}`)
    ),
    ...ownSettingLines(rep)
  ]
}

/** A line for each, whatever their values, since a line left out would read as safe. */
export const ownSettingLines = (rep: Report): Lines =>
  section(
    "What this root does by itself:",
    rep.ownSettings.map((s) => `  ${ownSettingText(s, rep.newRoot)}`)
  )

const orNothing = (l: Line, nothing = "nothing"): Line => (l.value === "" ? { ...l, value: nothing } : l)

/**
 * Who could sign in and what they'd get. The line about what everyone gets is always there, because a
 * missing one would read as safe.
 */
export const signInLines = (s: SignIn | undefined): Lines => {
  if (s === undefined) return []
  const everyone = orNothing(s.everyone, "nothing, unless a role gives it")
  return [
    ...(s.who.length > 0
      ? ["Who can sign in:", ...s.who.map((l) => `  ${lineText(l, "has")}`)]
      : ["Sign-in: on this computer only, until a provider is added."]),
    ...s.goes.map((l) => `No longer able to sign in: ${l.value} (this root names it ${l.named})`),
    `Everyone who signs in through a provider gets: ${lineText(everyone, "gives")}`,
    ...(s.ifPolicyRemoved === ""
      ? []
      : [`If the access policy is removed, everyone who signs in through a provider gets: ${s.ifPolicyRemoved}`]),
    ...(s.origin === undefined ? [] : [`Address people sign in at: ${lineText(s.origin, "has")}`]),
    ...(s.mail === undefined ? [] : [`Mail server, which can read sign-in links: ${lineText(s.mail, "has")}`])
  ]
}

/** What each role gives and who has it, by name. Roles the root would lose come first. */
export const grantLines = (grants: ReadonlyArray<Grant>, gone: ReadonlyArray<Grant>): Lines =>
  section("What each role gives, and who has it:", [
    ...gone.flatMap((g) => [
      `  No longer a role here: ${g.role} (this root gives ${orNothing(g.gives).value})`,
      ...whoLines(g.who)
    ]),
    ...grants.flatMap((g) => [
      `  ${g.role}: ${lineText(orNothing(g.gives), "gives")}${g.default ? " (everyone who signs in through a provider has this)" : ""}`,
      ...(g.who.length > 0 ? whoLines(g.who) : [g.default ? "    nobody else" : "    nobody"])
    ])
  ])

/** Who has a role, up to the cap, then how many it left out and what's changing for them. */
const whoLines = (who: ReadonlyArray<Line>): Lines =>
  capped(
    who,
    MAX_GRANT_LINES,
    (l) => [l.against === AGAINST_GONE ? `    no longer has this role: ${l.value}` : `    ${lineText(l, "has")}`],
    (hidden) => {
      const newOnes = hidden.filter((l) => l.against === AGAINST_NEW).length
      const leaving = hidden.filter((l) => l.against === AGAINST_GONE).length
      let more = `    and ${hidden.length} more`
      if (newOnes > 0) more += `, ${newOnes} of them new`
      if (leaving > 0) more += `, ${leaving} of them losing this role`
      return more + ". All of them: restore --dry-run --json"
    }
  )

/** A path as one word to paste from any folder. */
const pasteable = (path: string): string => shellQuote(printable(path))

/** What to do after a restore from the backup at `file`. */
export const nextLines = (report: Report, done: Done, file: string): Lines => {
  const rep = printableReport(report)
  const cli = "local-base --root " + shellQuote(rep.target)
  const [held, ...others] = rep.keysHeldBack
  const flag = held !== undefined && others.length === 0 ? bringBackFlag(held.id) : "--bring-back-key <id>"
  return [
    `Restored to ${rep.target}. Nothing was started.`,
    `Next:`,
    `  Start it: ${cli} start`,
    ...(held === undefined
      ? []
      : [
          `  A key held back can still come back from this backup: ${cli} restore --replace ${flag} ${pasteable(absPath(file))}`
        ]),
    rep.signInProviders.length === 0
      ? `  Everyone must sign in again. For a sign-in link: ${cli} access login-link`
      : `  Everyone must sign in again.`,
    ...section(
      `  Install any of these it doesn't have: ${rep.manifest.modelsToInstall.join(", ")}`,
      rep.manifest.modelsToInstall.length > 0 ? [`    ${cli} models install <id>`] : []
    ),
    // Never the file's own command: one built here, from fields it checked, or none.
    ...rep.putBack.map((p) =>
      p.command === ""
        ? `  Put back ${p.name} by hand: this file doesn't say how in a way this version can check.`
        : `  Put back ${p.name}: ${forRoot(p.command, rep.target)}`
    ),
    // Last, so it isn't missed. These files hold secrets.
    ...(done.beforeDir === ""
      ? []
      : [
          `The old files are in ${printable(done.beforeDir)}. They hold secrets. When you no longer need them: rm -rf ${pasteable(done.beforeDir)}`
        ])
  ]
}
