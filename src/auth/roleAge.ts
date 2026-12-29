// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Which permissions are newer than a role. A new version can add permissions, which the roles there are
 * don't have, and since nobody can grant what they don't hold, nobody could add them in Admin. So
 * LocalBase remembers which permissions each role has had a say on: those there were when it was made, and
 * any it has held since. A role that holds all of those was never limited, and what it lacks is newer than
 * it. One that lacks any of them was limited on purpose, and nothing is offered for it.
 *
 * This only says what is newer. `local-base access policy grant` on the host adds it.
 */
import { Effect } from "effect"
import { isObject } from "../shared/guards.ts"
import { deleteSetting, ROLES_KNOWN_KEY, setSetting, setting } from "../store/settings.ts"
import { canonical, type Permission, PERMISSIONS } from "./auth.ts"
import { query, scanNullString, scanString, type Sql } from "./sqlscan.ts"

/** The first permissions there were. A role with no note may be older than any other. Never add to these. */
export const FIRST: ReadonlyArray<Permission> = [
  "inference:chat",
  "inference:embeddings",
  "inference:image",
  "inference:video",
  "inference:speech",
  "inference:transcription",
  "models:read",
  "models:manage",
  "keys:read",
  "keys:manage",
  "access:read",
  "access:manage"
]

interface Note {
  /** The permissions the role had a say on. */
  readonly known: ReadonlyArray<string>
  /** What it held then. When it holds something else now, a version without notes changed it. */
  readonly held: ReadonlyArray<string>
}

const same = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => a.join() === b.join()

/** When a version without notes changed the role, its note still proves what was withheld from it before. */
const knownTo = (held: ReadonlyArray<string>, note: Note | undefined): ReadonlyArray<string> => {
  if (note === undefined) return FIRST
  return same(note.held, held) ? note.known : canonical([...FIRST, ...note.known.filter((p) => !note.held.includes(p))])
}

/** The permissions newer than a role that holds these, or none when it was limited. */
export const newerThan = (held: ReadonlyArray<string>, note: Note | undefined): Array<string> => {
  const known = knownTo(held, note)
  return known.every((p) => held.includes(p)) ? PERMISSIONS.filter((p) => !known.includes(p) && !held.includes(p)) : []
}

const permissionsIn = (v: unknown) => (Array.isArray(v) ? canonical(v.filter((p) => typeof p === "string")) : [])

/** The notes by role id. One that can't be read is as if it were never made. */
const readNotes = (sql: Sql) =>
  Effect.map(setting(sql, ROLES_KNOWN_KEY), (stored) => {
    const notes = new Map<string, Note>()
    let all: unknown
    try {
      all = JSON.parse(stored ?? "{}")
    } catch {
      return notes
    }
    if (!isObject(all)) return notes
    for (const [id, note] of Object.entries(all)) {
      if (isObject(note) && Array.isArray(note.known) && Array.isArray(note.held))
        notes.set(id, { known: permissionsIn(note.known), held: permissionsIn(note.held) })
    }
    return notes
  })

/** Every role by its id, with what it holds. */
export const heldByRole = Effect.fnUntraced(function* (sql: Sql) {
  const roles = new Map<string, { readonly name: string; held: Array<string> }>()
  const rows = yield* query(
    sql,
    `SELECT r.id AS id, r.name AS name, p.permission AS permission FROM auth_roles r
      LEFT JOIN auth_role_permissions p ON p.role_id = r.id ORDER BY r.name`
  )
  for (const row of rows) {
    const id = yield* scanString(row, "id", 0)
    const role = roles.get(id) ?? { name: yield* scanString(row, "name", 1), held: [] }
    const permission = scanNullString(row, "permission")
    if (permission !== undefined) role.held.push(permission)
    roles.set(id, role)
  }
  for (const role of roles.values()) role.held = canonical(role.held)
  return roles
})
type Held = Effect.Success<ReturnType<typeof heldByRole>>

/** Notes what the roles hold now, in the transaction that changed them. `before` is what they held before it. */
export const noteRoles = Effect.fnUntraced(function* (sql: Sql, before: Held) {
  const notes = yield* readNotes(sql)
  const next: Record<string, Note> = {}
  for (const [id, { held }] of yield* heldByRole(sql)) {
    const was = before.get(id)?.held
    const known = was === undefined ? PERMISSIONS : canonical([...knownTo(was, notes.get(id)), ...was, ...held])
    next[id] = { known, held }
  }
  yield* setSetting(sql, ROLES_KNOWN_KEY, JSON.stringify(next))
})

/** Forgets the notes, with the roles they are about. */
export const forgetRoles = (sql: Sql) => deleteSetting(sql, ROLES_KNOWN_KEY)

export interface AgedRole {
  readonly id: string
  readonly name: string
  readonly held: ReadonlyArray<string>
  /** The permissions newer than the role, which it lacks. */
  readonly newer: ReadonlyArray<string>
}

/** The roles by name, with the permissions newer than each. */
export const agedRoles = Effect.fnUntraced(function* (sql: Sql) {
  const notes = yield* readNotes(sql)
  return [...(yield* heldByRole(sql))].map(([id, { name, held }]): AgedRole => ({
    id,
    name,
    held,
    newer: newerThan(held, notes.get(id))
  }))
})

/** The command that adds permissions to a role on the host: those named, or all that are newer than it. */
export const grantCommand = (role: string, ...permissions: ReadonlyArray<Permission>): string =>
  `local-base access policy grant ${role}${permissions.length > 0 ? ` --permissions ${permissions.join(",")}` : ""}`
