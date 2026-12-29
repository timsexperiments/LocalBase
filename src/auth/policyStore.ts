// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The stored policy: its rows, read, replaced and cleared. */
import { Effect } from "effect"
import { compare } from "../collate/collate.ts"
import { uuid } from "../store/keys.ts"
import { transaction } from "../store/transactions.ts"
import { canonical } from "./auth.ts"
import {
  AccessError,
  type Binding,
  binding,
  bindingId,
  bindingJSON,
  normalizePolicy,
  now,
  type Policy,
  type Role
} from "./policy.ts"
import { forgetRoles, heldByRole, noteRoles } from "./roleAge.ts"
import { type Db, exec, query, scanNullString, scanString, type Sql } from "./sqlscan.ts"

/** Orders ASCII names as collate does. */
const localeLess = (a: string, b: string): number => compare(a, b)

/** Whether a policy is stored, so that people have roles. */
export const hasPolicy = (sql: Sql) =>
  Effect.map(query(sql, `SELECT 1 FROM auth_settings WHERE id = 'default'`), (rows) => rows.length > 0)

/** The stored policy, or undefined when none is configured. */
export const loadPolicy = Effect.fnUntraced(function* (sql: Sql) {
  const settings = yield* query(sql, `SELECT default_role_id FROM auth_settings WHERE id = 'default'`)
  const setting = settings[0]
  if (setting === undefined) return undefined
  const defaultId = scanNullString(setting, "default_role_id")
  const names = new Map<string, string>()
  const roles: Array<Role> = []
  for (const r of yield* query(sql, `SELECT id, name, description FROM auth_roles`)) {
    const id = yield* scanString(r, "id", 0)
    const role: Role = {
      name: yield* scanString(r, "name", 1),
      description: yield* scanString(r, "description", 2),
      permissions: []
    }
    names.set(id, role.name)
    roles.push(role)
  }
  const perms = new Map<string, Array<string>>()
  for (const r of yield* query(sql, `SELECT role_id, permission FROM auth_role_permissions`)) {
    const name = names.get(yield* scanString(r, "role_id", 0)) ?? ""
    const perm = yield* scanString(r, "permission", 1)
    const list = perms.get(name)
    if (list === undefined) perms.set(name, [perm])
    else list.push(perm)
  }
  for (const role of roles) role.permissions = canonical(perms.get(role.name) ?? [])
  roles.sort((a, b) => localeLess(a.name, b.name))
  const bindings: Array<Binding> = []
  for (const r of yield* query(sql, `SELECT role_id, issuer, subject FROM auth_subject_role_bindings`)) {
    bindings.push(
      binding({
        kind: "subject",
        role: names.get(yield* scanString(r, "role_id", 0)) ?? "",
        issuer: yield* scanString(r, "issuer", 1),
        subject: yield* scanString(r, "subject", 2)
      })
    )
  }
  for (const r of yield* query(
    sql,
    `SELECT b.role_id AS role_id, b.email AS email, COALESCE(i.issuer, '') AS issuer FROM auth_email_role_bindings b
		LEFT JOIN binding_issuers i ON i.kind = 'email' AND i.role_id = b.role_id AND i.value = b.email`
  )) {
    bindings.push(
      binding({
        kind: "email",
        role: names.get(yield* scanString(r, "role_id", 0)) ?? "",
        email: yield* scanString(r, "email", 1),
        issuer: yield* scanString(r, "issuer", 2)
      })
    )
  }
  for (const r of yield* query(
    sql,
    `SELECT b.role_id AS role_id, b.domain AS domain, COALESCE(i.issuer, '') AS issuer FROM auth_domain_role_bindings b
		LEFT JOIN binding_issuers i ON i.kind = 'email-domain' AND i.role_id = b.role_id AND i.value = b.domain`
  )) {
    bindings.push(
      binding({
        kind: "email-domain",
        role: names.get(yield* scanString(r, "role_id", 0)) ?? "",
        domain: yield* scanString(r, "domain", 1),
        issuer: yield* scanString(r, "issuer", 2)
      })
    )
  }
  bindings.sort((a, b) => localeLess(bindingJSON(a), bindingJSON(b)))
  const p: Policy = {
    roles,
    bindings,
    defaultRole: defaultId === undefined ? undefined : names.get(defaultId)
  }
  return p
})

const nameBindingIssuer = (sql: Sql, kind: string, roleId: string, value: string, issuer: string) =>
  issuer === ""
    ? Effect.void
    : Effect.asVoid(
        exec(
          sql,
          `INSERT INTO binding_issuers (kind, role_id, value, issuer) VALUES (?, ?, ?, ?)`,
          kind,
          roleId,
          value,
          issuer
        )
      )

/** Replaces the stored policy. Removing a role that a managed user holds is a policy-conflict. */
export const applyPolicy = Effect.fnUntraced(function* (db: Db, p: Policy) {
  const invalid = normalizePolicy(p)
  if (invalid !== undefined) return yield* invalid
  const sql = db.sql
  yield* transaction(
    sql,
    Effect.gen(function* () {
      const ts = now()
      const before = yield* heldByRole(sql)
      const existing = new Map<string, string>()
      // A role that wasn't read would look new, and get a new id, leaving who holds it behind.
      for (const r of yield* query(sql, `SELECT id, name FROM auth_roles`)) {
        const id = yield* scanString(r, "id", 0)
        existing.set(yield* scanString(r, "name", 1), id)
      }
      const ids = new Map<string, string>()
      for (const r of p.roles) {
        const id = existing.get(r.name) ?? uuid()
        ids.set(r.name, id)
        yield* exec(
          sql,
          `INSERT INTO auth_roles (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
			ON CONFLICT (name) DO UPDATE SET description = excluded.description, updated_at = excluded.updated_at`,
          id,
          r.name,
          r.description,
          ts,
          ts
        )
      }
      for (const [, id] of [...existing].filter(([name]) => !ids.has(name))) {
        const held = yield* query(
          sql,
          `SELECT r.name AS name FROM auth_user_roles u JOIN auth_roles r ON u.role_id = r.id WHERE u.role_id = ? LIMIT 1`,
          id
        )
        const row = held[0]
        if (row !== undefined) {
          const name = yield* scanString(row, "name", 0)
          return yield* new AccessError({
            code: "policy-conflict",
            message: `Cannot remove browser access role ${name} while it is assigned to a managed user.`
          })
        }
      }
      for (const q of [
        `DELETE FROM auth_subject_role_bindings`,
        `DELETE FROM auth_email_role_bindings`,
        `DELETE FROM auth_domain_role_bindings`,
        `DELETE FROM binding_issuers`,
        `DELETE FROM auth_role_permissions`
      ]) {
        yield* exec(sql, q)
      }
      for (const [name, id] of existing) {
        if (!ids.has(name)) yield* exec(sql, `DELETE FROM auth_roles WHERE id = ?`, id)
      }
      for (const r of p.roles) {
        for (const perm of r.permissions) {
          yield* exec(
            sql,
            `INSERT INTO auth_role_permissions (role_id, permission) VALUES (?, ?)`,
            ids.get(r.name),
            perm
          )
        }
      }
      yield* noteRoles(sql, before)
      for (const b of p.bindings) {
        const roleId = ids.get(b.role) ?? ""
        switch (b.kind) {
          case "subject":
            yield* exec(
              sql,
              `INSERT INTO auth_subject_role_bindings (id, role_id, issuer, subject) VALUES (?, ?, ?, ?)`,
              bindingId(b.kind, roleId, b.issuer, b.subject),
              roleId,
              b.issuer,
              b.subject
            )
            break
          case "email":
            // One row per address and role; each provider vouching for it adds a name.
            yield* exec(
              sql,
              `INSERT INTO auth_email_role_bindings (id, role_id, email) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
              bindingId(b.kind, roleId, b.email),
              roleId,
              b.email
            )
            yield* nameBindingIssuer(sql, b.kind, roleId, b.email, b.issuer)
            break
          case "email-domain":
            yield* exec(
              sql,
              `INSERT INTO auth_domain_role_bindings (id, role_id, domain) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
              bindingId(b.kind, roleId, b.domain),
              roleId,
              b.domain
            )
            yield* nameBindingIssuer(sql, b.kind, roleId, b.domain, b.issuer)
            break
        }
      }
      const def = p.defaultRole === undefined ? null : (ids.get(p.defaultRole) ?? null)
      yield* exec(
        sql,
        `INSERT INTO auth_settings (id, default_role_id, updated_at) VALUES ('default', ?, ?)
		ON CONFLICT (id) DO UPDATE SET default_role_id = excluded.default_role_id, updated_at = excluded.updated_at`,
        def,
        ts
      )
    })
  )
})

/** Removes the policy; managed users block it. False when there was none. */
export const clearPolicy = Effect.fnUntraced(function* (db: Db) {
  const sql = db.sql
  return yield* transaction(
    sql,
    Effect.gen(function* () {
      if ((yield* query(sql, `SELECT id FROM auth_settings WHERE id = 'default'`)).length === 0) return false
      // Read as "nobody", every role and binding would go: a failed read stops it.
      if ((yield* query(sql, `SELECT id FROM auth_users WHERE status NOT IN ('removed') LIMIT 1`)).length > 0) {
        return yield* new AccessError({
          code: "policy-conflict",
          message: "Cannot clear the browser access policy while managed users exist."
        })
      }
      for (const q of [
        `DELETE FROM auth_subject_role_bindings`,
        `DELETE FROM auth_email_role_bindings`,
        `DELETE FROM auth_domain_role_bindings`,
        `DELETE FROM binding_issuers`,
        `DELETE FROM auth_settings`,
        `DELETE FROM auth_roles`
      ]) {
        yield* exec(sql, q)
      }
      yield* forgetRoles(sql)
      return true
    })
  )
})
