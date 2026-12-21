// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What a root does by itself, with nobody asking: settings whose effect none of the report's other lines
 * shows. Each is shown by what it does, read the way the code that acts on it reads it, and set against the
 * root being replaced (internal/backup/own_settings.go).
 */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { SPEECH_MARKING_KEY } from "../runtime/speech.ts"
import { nullText, rows, tableExists, withReadOnly } from "./db.ts"
import { refuse } from "./errors.ts"
import type { Options } from "./options.ts"

/**
 * ownSettings are read in this order. value is what each does, from the raw value or its absence, by the
 * same rule as its reader: the upgrade checker's enabled, and the speech marking.
 */
export const OWN_SETTINGS: ReadonlyArray<{
  readonly key: string
  readonly label: string
  readonly byDefault: string
  readonly value: (raw: string | undefined) => string
}> = [
  {
    key: "update.check",
    label: "Checks GitHub once a day for a newer version",
    byDefault: "off",
    value: (raw) => (raw === "on" ? "on" : "off")
  },
  {
    key: SPEECH_MARKING_KEY,
    label: "Marks synthesized speech as made by AI",
    byDefault: "on",
    value: (raw) => (raw === "off" ? "off" : "on")
  }
]

/** One setting that changes what the root does by itself, by what it does: on or off. */
export interface OwnSetting {
  readonly setting: string
  readonly value: string
  /** What the root being replaced does. "" on a new root, and when it can't be read. */
  readonly thisRoot: string
  readonly thisRootUnreadable: boolean
}

/** The line as it reads in a report. On a new root, a value is set against what a new root does. */
export const ownSettingText = (s: OwnSetting, newRoot: boolean): string => {
  const o = OWN_SETTINGS.find((x) => x.key === s.setting)
  const label = o?.label ?? s.setting
  const byDefault = o?.byDefault ?? ""
  const l = label + ": " + s.value
  if (s.thisRootUnreadable) return l + " (this root's setting can't be read)"
  if (newRoot && byDefault !== "" && s.value !== byDefault) return l + " (a new root has it " + byDefault + ")"
  if (!newRoot && s.thisRoot !== "" && s.thisRoot !== s.value) return l + " (this root has it " + s.thisRoot + ")"
  return l
}

/**
 * Prints last, just before the question, because turning marking off makes the person answerable for
 * telling people the speech was made by AI.
 */
export const MARKING_OFF_CAUTION = `This turns off marking synthesized speech as made by AI. Telling people it is becomes your responsibility. See "What this root does by itself" above.`
/** For a file that turns marking off over a root whose setting can't be read. */
export const MARKING_UNKNOWN_CAUTION = `This may turn off marking synthesized speech as made by AI, since this root's setting can't be read. See "What this root does by itself" above.`

/**
 * readOwnSettings says what each setting does in a database. One with no settings table has the defaults,
 * since a root last opened by an older version has none. A failed read is an error.
 */
export const readOwnSettings = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const present = yield* tableExists(sql, "go_settings")
    const out = new Map<string, string>()
    for (const o of OWN_SETTINGS) {
      let raw: string | undefined
      if (present) {
        const r = yield* rows(sql, `SELECT value FROM go_settings WHERE key = ?`, [o.key])
        if (r.length > 0) raw = nullText(r[0]?.[0]) ?? ""
      }
      out.set(o.key, o.value(raw))
    }
    return out
  })

/**
 * Refuses a backup whose own settings can't be read. The schema check already refuses a settings table
 * defined differently, so this is for whatever gets past it.
 */
export const backupOwnSettings = (sql: SqlClient.SqlClient) =>
  readOwnSettings(sql).pipe(Effect.mapError((e) => refuse("The settings in this backup can't be read: %v", e)))

/** Reads the root being replaced. A failure is returned, and the report says that setting can't be read. */
export const liveOwnSettings = (liveDB: string, liveErr: unknown, o: Options) =>
  liveErr !== undefined ? Effect.fail(liveErr) : withReadOnly(liveDB, o, ({ sql }) => readOwnSettings(sql))

/**
 * Sets what the backup does against what the root being replaced does. The caution is for marking turned
 * off, here or maybe here.
 */
export const ownSettingsReport = (
  backed: ReadonlyMap<string, string>,
  live: ReadonlyMap<string, string>,
  liveErr: unknown,
  newRoot: boolean
): { readonly settings: Array<OwnSetting>; readonly caution: string } => {
  const out: Array<OwnSetting> = []
  let caution = ""
  for (const o of OWN_SETTINGS) {
    const value = backed.get(o.key) ?? ""
    let thisRoot = o.byDefault
    let shown = ""
    let unreadable = false
    if (newRoot) {
      // nothing to set it against
    } else if (liveErr !== undefined) unreadable = true
    else {
      shown = live.get(o.key) ?? ""
      thisRoot = shown
    }
    if (o.key === SPEECH_MARKING_KEY && value === "off") {
      if (unreadable) caution = MARKING_UNKNOWN_CAUTION
      else if (thisRoot === "on") caution = MARKING_OFF_CAUTION
    }
    out.push({ setting: o.key, value, thisRoot: shown, thisRootUnreadable: unreadable })
  }
  return { settings: out, caution }
}
