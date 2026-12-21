// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a restore does with the keys of the root it replaces (keys_test.go). */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { DEFAULT_KEY_SCOPES, PERMISSIONS } from "../../src/auth/auth.ts"
import { Refused, stage } from "../../src/backup/backup.ts"
import { GRANTS_CHANGED_CAUTION, GRANTS_UNKNOWN_CAUTION } from "../../src/backup/grants.ts"
import type { KeyChange, Report } from "../../src/backup/report.ts"
import { beyondRequests, type ComparedKey } from "../../src/backup/restoreCompare.ts"
import {
  SIGN_IN_CHANGED_CAUTION,
  SIGN_IN_UNKNOWN_CAUTION,
  signInReport,
  type SignInValues
} from "../../src/backup/signin.ts"
import type { Root } from "../../src/root/root.ts"
import * as Store from "../../src/store/store.ts"
import {
  cleanUpAfterAll,
  create,
  editedBackup,
  fail,
  newRoot,
  ok,
  onRootDB,
  restore,
  result,
  stageReport,
  tempDir,
  text,
  withRole,
  withStore
} from "./helpers.ts"

cleanUpAfterAll()

/** A root with one key, and a backup made while that key was as it started. */
const withKey = async () => {
  const { r, secret } = await newRoot(tempDir())
  const file = (await create(r, false)).output
  const found = await withStore(r.db, (st) => st.resolveAPIKey(secret))
  if (found === undefined || found === null) throw new Error("lookup")
  return { r, secret, file, id: found.id }
}

const works = (dbPath: string, secret: string) =>
  withStore(dbPath, (st) => Effect.map(st.resolveAPIKey(secret), (k) => k !== undefined && k !== null))

const rotate = (r: Root, id: string) => withStore(r.db, (st) => Effect.map(st.rotateAPIKey(id), (x) => x.raw))

/** Every column that decides what a key is, as text, so that nothing can change unseen. */
const row = (r: Root, id: string) =>
  withStore(r.db, (st) =>
    Effect.map(
      st.sql.unsafe(
        `SELECT quote(name)||quote(prefix)||quote(key_hash)||quote(scopes)||quote(last_rotated_at)||quote(expires_at)||quote(revoked_at) FROM api_keys WHERE id = ?`,
        [id]
      ).values,
      (rows) => String(rows[0]?.[0])
    )
  )

/** Restores over the root, taking the backup's version of the keys named. */
const restoreNaming = async (file: string, target: string, ...ids: ReadonlyArray<string>) => {
  const s = await ok(stage(file, target, true, ids))
  await ok(s.commit())
  return s.report
}

const change = (id: string, name: string, why: string): KeyChange => ({ id, name, why })

const noKeys = (rep: Report, ...except: ReadonlyArray<string>) => {
  for (const [name, list] of Object.entries({
    kept: rep.keysKept,
    "left out": rep.keysLeftOut,
    "brought back": rep.keysBroughtBack,
    lost: rep.keysLost,
    active: rep.keysActive
  })) {
    if (!except.includes(name)) expect([name, list]).toEqual([name, []])
  }
}

const ADMIN_SECRET = "lb_a-secret-for-the-key-a-file-planted"

/** addAdminKey puts a key in a backup that the root has never had, one that can run the root. */
const addAdminKey = (file: string, scopes: string) =>
  editedBackup(
    file,
    `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_rotated_at, scopes)
		VALUES ('key_admin', 'admin', 'lb_admin', '${Store.hashKey(ADMIN_SECRET)}', 'x', 'x', '${scopes}')`
  )

describe("keys", () => {
  // A key is rotated because its secret may have got out, so an older backup can't bring that secret back.
  test("a rotated key stays rotated", async () => {
    const k = await withKey()
    const current = await rotate(k.r, k.id)
    const before = await row(k.r, k.id)
    const { report } = await restore(k.file, k.r.dir, true)
    expect(await works(k.r.db, k.secret)).toBe(false)
    expect(await works(k.r.db, current)).toBe(true)
    expect(await row(k.r, k.id)).toBe(before)
    expect(report.keysKept).toEqual([change(k.id, "kept", "rotated")])
    noKeys(report, "kept")
  })

  // Named, the backup's version comes back whole, and the report says which.
  test("a rotated key comes back only by name", async () => {
    const k = await withKey()
    const current = await rotate(k.r, k.id)
    const rep = await restoreNaming(k.file, k.r.dir, k.id)
    expect(await works(k.r.db, k.secret)).toBe(true)
    expect(await works(k.r.db, current)).toBe(false)
    expect(rep.keysBroughtBack).toEqual([change(k.id, "kept", "rotated")])
    noKeys(rep, "brought back")
  })

  // Naming one key leaves the others to the rule.
  test("naming one key leaves the others", async () => {
    const k = await withKey()
    const other = await withStore(k.r.db, (st) => st.createAPIKey("other", ["inference:chat"]))
    const file = (await create(k.r, false)).output
    await rotate(k.r, k.id)
    const otherNow = await rotate(k.r, other.key.id)
    const rep = await restoreNaming(file, k.r.dir, k.id)
    expect(await works(k.r.db, k.secret)).toBe(true)
    expect(await works(k.r.db, other.raw)).toBe(false)
    expect(await works(k.r.db, otherNow)).toBe(true)
    expect(rep.keysBroughtBack).toEqual([change(k.id, "kept", "rotated")])
    expect(rep.keysKept).toEqual([change(other.key.id, "other", "rotated")])
  })

  // A file with any one thing about a key different: what the root has wins, in every column.
  for (const [column, value, why] of [
    ["key_hash", "'another hash'", "rotated"],
    ["prefix", "'lb_other'", "rotated"],
    ["last_rotated_at", "'2001-01-01T00:00:00.000Z'", "rotated"],
    ["scopes", `'["keys:manage"]'`, "permissions changed"],
    ["expires_at", "'2099-01-01T00:00:00.000Z'", "expiry changed"],
    ["name", "'another name'", "renamed"],
    ["revoked_at", "'2001-01-01T00:00:00.000Z'", "revoked in this backup and not on this root"]
  ] as const) {
    test(`each thing about a key is compared: ${column}`, async () => {
      const k = await withKey()
      const bad = await editedBackup(k.file, `UPDATE api_keys SET ${column} = ${value} WHERE id = '${k.id}'`)
      const before = await row(k.r, k.id)
      const { report } = await restore(bad, k.r.dir, true)
      expect(await row(k.r, k.id)).toBe(before)
      expect(await works(k.r.db, k.secret)).toBe(true)
      expect(report.keysKept).toEqual([change(k.id, "kept", why)])
      expect(report.revocationsKept).toBe(0)
    })
  }

  // Where nothing could show a key was never there, one that can run the root stays out and an ordinary one
  // comes: on a root with no keys, on a new root, and on one that can't be read. Named, it comes.
  const targets: Record<string, (k: Awaited<ReturnType<typeof withKey>>) => Promise<readonly [string, boolean]>> = {
    "a root with no keys": async (k) => {
      await withStore(k.r.db, (st) => st.deleteAPIKey(k.id))
      return [k.r.dir, true]
    },
    "a new root": async () => [join(tempDir(), "target"), false],
    "a root that can't be read": async (k) => {
      for (const suffix of ["-wal", "-shm"]) fs.rmSync(k.r.db + suffix, { force: true })
      fs.writeFileSync(k.r.db, "not a database ".repeat(400), { mode: 0o600 })
      return [k.r.dir, true]
    }
  }
  for (const [name, target] of Object.entries(targets)) {
    test(`an admin key is held back where there is nothing to compare: ${name}`, async () => {
      const k = await withKey()
      const bad = await addAdminKey(k.file, `["inference:chat","keys:manage","access:manage"]`)
      const [where, replace] = await target(k)
      const s = await ok(stage(bad, where, replace))
      await ok(s.commit())
      expect(s.report.keysHeldBack).toEqual([change("key_admin", "admin", "access:manage, keys:manage")])
      expect(s.report.keysActive).toEqual([change(k.id, "kept", "inference:chat")])
      expect(await works(join(where, "local-base.db"), ADMIN_SECRET)).toBe(false)
      expect(await works(join(where, "local-base.db"), k.secret)).toBe(true)
    })
    // Named, it comes in each of these, since a broken root is just when a backup is needed.
    test(`an admin key is held back where there is nothing to compare: ${name}, naming it`, async () => {
      const k = await withKey()
      const bad = await addAdminKey(k.file, `["inference:chat","keys:manage","access:manage"]`)
      const [where, replace] = await target(k)
      const s = await ok(stage(bad, where, replace, ["key_admin"]))
      await ok(s.commit())
      expect(s.report.keysBroughtBack).toEqual([change("key_admin", "admin", "can do access:manage, keys:manage")])
      expect(s.report.keysHeldBack).toEqual([])
      expect(await works(join(where, "local-base.db"), ADMIN_SECRET)).toBe(true)
      expect(await works(join(where, "local-base.db"), k.secret)).toBe(true)
    })
  }

  // Named, it comes, and the report says what it can do.
  test("an admin key comes back by name", async () => {
    const k = await withKey()
    const bad = await addAdminKey(k.file, `["keys:manage"]`)
    await withStore(k.r.db, (st) => st.deleteAPIKey(k.id))
    const rep = await restoreNaming(bad, k.r.dir, "key_admin")
    expect(await works(k.r.db, ADMIN_SECRET)).toBe(true)
    expect(await works(k.r.db, k.secret)).toBe(true)
    expect(rep.keysBroughtBack).toEqual([change("key_admin", "admin", "can do keys:manage")])
    expect(rep.keysHeldBack).toEqual([])
    const active = new Set(rep.keysActive.map((a) => a.id))
    expect([active.has("key_admin"), active.has(k.id)]).toEqual([true, true])
  })

  // A name that matches nothing the restore would change is a mistake, and stops it.
  test("naming a key on a new root is refused", async () => {
    const k = await withKey()
    await fail(stage(k.file, join(tempDir(), "target"), false, [k.id]))
  })

  test("the same keys say nothing", async () => {
    const k = await withKey()
    const { report } = await restore(k.file, k.r.dir, true)
    noKeys(report)
  })

  test("the key lists hold no secret", async () => {
    const k = await withKey()
    await rotate(k.r, k.id)
    const s = await ok(stage(k.file, k.r.dir, true))
    s.discard()
    const b = JSON.stringify(s.report)
    expect(b).not.toContain(k.secret)
    expect(text(b)).not.toContain(Store.hashKey(k.secret))
  })
})

const oneKey = (got: ReadonlyArray<KeyChange>, want: KeyChange) => expect(got).toEqual([want])

const dropScopes = (r: Root) => onRootDB(r.db, `ALTER TABLE api_keys DROP COLUMN scopes`)

const unreadable = (r: Root) => {
  for (const suffix of ["-wal", "-shm"]) fs.rmSync(r.db + suffix, { force: true })
  fs.writeFileSync(r.db, "not a database ".repeat(400), { mode: 0o600 })
}

const refusedStage = async (file: string, target: string, replace: boolean, ids: ReadonlyArray<string>) => {
  const r = await result(stage(file, target, replace, ids))
  if (r._tag === "Success") {
    r.success.discard()
    throw new Error("not refused")
  }
  expect(r.failure).toBeInstanceOf(Refused)
  return r.failure
}

const insertKey = (id: string, scopes = "[]") =>
  `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_rotated_at, scopes) VALUES ('${id}', 'n', 'p', 'h${id}', 'x', 'x', '${scopes}')`

const LETTERS = ["f", "c", "a", "e", "b", "d"]
const SORTED = ["a", "b", "c", "d", "e", "f"]

const signInValues = (v: Partial<SignInValues>): SignInValues => ({
  ways: [],
  everyone: [],
  ifRemoved: [],
  origin: "",
  mail: "",
  accessErr: undefined,
  mailErr: undefined,
  policyErr: undefined,
  ...v
})

const comparedKey = (scopes: string): ComparedKey => ({
  name: "",
  prefix: "",
  hash: "",
  rotated: "",
  scopes,
  expires: undefined,
  revoked: undefined
})

describe("keys, more", () => {
  test("every permission beyond making requests is held back", async () => {
    for (const scope of [...PERMISSIONS, "something:new", "*"]) {
      const got = beyondRequests(comparedKey(`["${scope}"]`))
      if (DEFAULT_KEY_SCOPES.includes(scope)) expect([scope, got]).toEqual([scope, []])
      else expect([scope, got]).toEqual([scope, [scope]])
    }
    // One through a real restore, for each side of that line.
    const k = await withKey()
    for (const [scope, held] of [
      ["something:new", true],
      [DEFAULT_KEY_SCOPES[0] ?? "", false]
    ] as const) {
      const rep = await stageReport(await addAdminKey(k.file, `["${scope}"]`), join(tempDir(), "target"), false)
      if (held) oneKey(rep.keysHeldBack, change("key_admin", "admin", scope))
      else expect(rep.keysHeldBack).toEqual([])
    }
  })

  // A key held back isn't lost for as long as there's the backup: the same restore again, naming it.
  test("a held-back key can come back after the restore, with other keys there by then", async () => {
    const k = await withKey()
    const bad = await addAdminKey(k.file, `["keys:manage"]`)
    const target = join(tempDir(), "target")
    await ok((await ok(stage(bad, target, false))).commit())
    const db = join(target, "local-base.db")
    expect(await works(db, ADMIN_SECRET)).toBe(false)
    const rep = await restoreNaming(bad, target, "key_admin")
    expect(await works(db, ADMIN_SECRET)).toBe(true)
    expect(await works(db, k.secret)).toBe(true)
    oneKey(rep.keysBroughtBack, change("key_admin", "admin", "this root doesn't have it"))
  })

  test("a held-back key can come back after the restore, with no keys there", async () => {
    const k = await withKey()
    const bad = await editedBackup(
      k.file,
      `DELETE FROM api_keys`,
      `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_rotated_at, scopes)
			VALUES ('key_admin', 'admin', 'lb_admin', '${Store.hashKey(ADMIN_SECRET)}', 'x', 'x', '["keys:manage"]')`
    )
    const target = join(tempDir(), "target")
    await ok((await ok(stage(bad, target, false))).commit())
    const rep = await restoreNaming(bad, target, "key_admin")
    expect(await works(join(target, "local-base.db"), ADMIN_SECRET)).toBe(true)
    oneKey(rep.keysBroughtBack, change("key_admin", "admin", "can do keys:manage"))
  })

  // When the root can't be read, what changes isn't known, so that's what's said, for roles and sign-in.
  test("an unreadable root says it may change things", async () => {
    const { rootDir, file } = await withRole()
    fs.writeFileSync(join(rootDir, "local-base.db"), "not a database ".repeat(400), { mode: 0o600 })
    const rep = await stageReport(file, rootDir, true)
    expect([rep.cautions.includes(GRANTS_UNKNOWN_CAUTION), rep.cautions.includes(GRANTS_CHANGED_CAUTION)]).toEqual([
      true,
      false
    ])
    expect([rep.cautions.includes(SIGN_IN_UNKNOWN_CAUTION), rep.cautions.includes(SIGN_IN_CHANGED_CAUTION)]).toEqual([
      true,
      false
    ])
  })

  // What can be read and differs is still said to change, whatever else can't be read.
  test("a known change is said to change things", () => {
    const { caution } = signInReport(
      signInValues({ mail: "new.example:25" }),
      signInValues({ mail: "old.example:25", accessErr: new Error("canceled") })
    )
    expect(caution).toBe(SIGN_IN_CHANGED_CAUTION)
  })

  test("permissions that don't read are more than making requests", () => {
    expect(beyondRequests(comparedKey("not a list"))).toEqual(["not a list"])
  })

  test("keys held back are in order", async () => {
    const k = await withKey()
    const bad = await editedBackup(k.file, ...LETTERS.map((l) => insertKey("key_" + l, `["keys:manage"]`)))
    const rep = await stageReport(bad, join(tempDir(), "target"), false)
    expect(rep.keysHeldBack.map((h) => h.id)).toEqual(SORTED.map((l) => "key_" + l))
  })

  // A revoked key does nothing, so nothing is said about it, and it stays revoked.
  test("a revoked admin key is not held back", async () => {
    const k = await withKey()
    const bad = await editedBackup(
      k.file,
      `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_rotated_at, revoked_at, scopes)
		VALUES ('key_admin', 'admin', 'lb_admin', '${Store.hashKey(ADMIN_SECRET)}', 'x', 'x', 'x', '["keys:manage"]')`
    )
    const target = join(tempDir(), "target")
    const s = await ok(stage(bad, target, false))
    await ok(s.commit())
    expect(s.report.keysHeldBack).toEqual([])
    expect(await works(join(target, "local-base.db"), ADMIN_SECRET)).toBe(false)
  })

  // A root with keys of its own has this covered already: the key stays out unless it's named.
  test("an admin key stays out of a root with keys", async () => {
    const k = await withKey()
    const bad = await addAdminKey(k.file, `["keys:manage"]`)
    const { report } = await restore(bad, k.r.dir, true)
    oneKey(report.keysLeftOut, change("key_admin", "admin", "keys:manage"))
    noKeys(report, "left out")
    expect(await works(k.r.db, ADMIN_SECRET)).toBe(false)
    const rep = await restoreNaming(bad, k.r.dir, "key_admin")
    expect(await works(k.r.db, ADMIN_SECRET)).toBe(true)
    oneKey(rep.keysBroughtBack, change("key_admin", "admin", "this root doesn't have it"))
  })

  // A root too old to say what its key may do can't vouch for a file saying it may run the root.
  test("a root older than key permissions cannot vouch for an admin key", async () => {
    const k = await withKey()
    const bad = await editedBackup(k.file, `UPDATE api_keys SET scopes = '["keys:manage"]' WHERE id = '${k.id}'`)
    await dropScopes(k.r)
    const rep = await stageReport(bad, k.r.dir, true)
    oneKey(rep.keysHeldBack, change(k.id, "kept", "keys:manage"))
    expect(rep.keysActive).toEqual([])
    const named = await ok(stage(bad, k.r.dir, true, [k.id]))
    named.discard()
    oneKey(named.report.keysBroughtBack, change(k.id, "kept", "can do keys:manage"))
    // Revoked in the file, it does nothing, so there's nothing to hold back.
    const revoked = await editedBackup(
      k.file,
      `UPDATE api_keys SET scopes = '["keys:manage"]', revoked_at = 'x' WHERE id = '${k.id}'`
    )
    expect((await stageReport(revoked, k.r.dir, true)).keysHeldBack).toEqual([])
  })

  // Everything that differs is named, and comparing is by what's stored, not by a date alone.
  test("everything that differs is said", async () => {
    const k = await withKey()
    const bad = await editedBackup(
      k.file,
      `UPDATE api_keys SET key_hash = 'x', scopes = '["keys:manage"]', name = 'y' WHERE id = '${k.id}'`
    )
    const rep = await stageReport(bad, k.r.dir, true)
    oneKey(rep.keysKept, change(k.id, "kept", "rotated, permissions changed, renamed"))
  })

  // A key narrowed on this root doesn't get back what it could do.
  test("narrowed permissions stay narrow", async () => {
    const { r } = await newRoot(tempDir())
    const strong = await withStore(r.db, (st) => st.createAPIKey("strong", ["inference:chat", "keys:manage"]))
    const file = (await create(r, false)).output
    await withStore(r.db, (st) => st.setAPIKeyScopes(strong.key.id, ["inference:chat"]))
    const { report } = await restore(file, r.dir, true)
    const got = await withStore(r.db, (st) => st.resolveAPIKey(strong.raw))
    expect(got?.scopes).toEqual(["inference:chat"])
    oneKey(report.keysKept, change(strong.key.id, "strong", "permissions changed"))
  })

  // Revoked stays revoked unless it's named, and it's said either way.
  test("a revoked key comes back only by name", async () => {
    const k = await withKey()
    await withStore(k.r.db, (st) => st.revokeAPIKey(k.id))
    const { report } = await restore(k.file, k.r.dir, true)
    expect(await works(k.r.db, k.secret)).toBe(false)
    expect(report.revocationsKept).toBe(1)
    oneKey(report.keysKept, change(k.id, "kept", "revoked"))
    const rep = await restoreNaming(k.file, k.r.dir, k.id)
    expect(await works(k.r.db, k.secret)).toBe(true)
    expect(rep.revocationsKept).toBe(0)
    oneKey(rep.keysBroughtBack, change(k.id, "kept", "revoked on this root, and would work again"))
  })

  // Going back, a key revoked on this root says it would work again, before anything else that differs.
  test("a revoked key going back says it would work again", async () => {
    const k = await withKey()
    await withStore(k.r.db, (st) => st.revokeAPIKey(k.id))
    const rotated = await editedBackup(k.file, `UPDATE api_keys SET key_hash = 'x' WHERE id = '${k.id}'`)
    oneKey((await stageReport(rotated, k.r.dir, true)).keysKept, change(k.id, "kept", "revoked, rotated"))
    const s = await ok(stage(rotated, k.r.dir, true, [k.id]))
    s.discard()
    oneKey(s.report.keysBroughtBack, change(k.id, "kept", "revoked on this root, and would work again, rotated"))
  })

  test("revoked in both says nothing", async () => {
    const k = await withKey()
    await withStore(k.r.db, (st) => st.revokeAPIKey(k.id))
    const file = (await create(k.r, false)).output
    const bad = await editedBackup(
      file,
      `UPDATE api_keys SET revoked_at = '2001-01-01T00:00:00.000Z' WHERE id = '${k.id}'`
    )
    noKeys(await stageReport(bad, k.r.dir, true))
  })

  // Removed from this root, or never on it: a backup doesn't get to add a key, unless it's named.
  test("a key this root does not have stays out", async () => {
    const k = await withKey()
    const other = await withStore(k.r.db, (st) =>
      Effect.gen(function* () {
        const made = yield* st.createAPIKey("made since", ["inference:chat"])
        yield* st.deleteAPIKey(k.id)
        return made
      })
    )
    const rep = await stageReport(k.file, k.r.dir, true)
    oneKey(rep.keysLeftOut, change(k.id, "kept", "inference:chat"))
    oneKey(rep.keysLost, { id: other.key.id, name: "made since", why: "" })
    noKeys(rep, "left out", "lost")
    await restore(k.file, k.r.dir, true)
    expect(await works(k.r.db, k.secret)).toBe(false)
    expect(await works(k.r.db, other.raw)).toBe(false)
  })

  // A key already revoked on this root does nothing, so its going isn't worth saying.
  test("a revoked key the backup does not hold is not lost", async () => {
    const k = await withKey()
    await withStore(k.r.db, (st) =>
      Effect.flatMap(st.createAPIKey("revoked since", ["inference:chat"]), (g) => st.revokeAPIKey(g.key.id))
    )
    noKeys(await stageReport(k.file, k.r.dir, true))
  })

  test("a key this root does not have comes back by name", async () => {
    const k = await withKey()
    await withStore(k.r.db, (st) =>
      Effect.andThen(st.createAPIKey("made since", ["inference:chat"]), st.deleteAPIKey(k.id))
    )
    const rep = await restoreNaming(k.file, k.r.dir, k.id)
    expect(await works(k.r.db, k.secret)).toBe(true)
    oneKey(rep.keysBroughtBack, change(k.id, "kept", "this root doesn't have it"))
    expect(rep.keysLeftOut).toEqual([])
  })

  // A file adding a key to a root that has its own: it's the same case, and it stays out.
  test("a key added to a file stays out", async () => {
    const k = await withKey()
    const bad = await editedBackup(
      k.file,
      `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_rotated_at, scopes)
		VALUES ('key_added', 'added', 'lb_added', 'added hash', 'x', 'x', '["keys:manage"]')`
    )
    const { report } = await restore(bad, k.r.dir, true)
    oneKey(report.keysLeftOut, change("key_added", "added", "keys:manage"))
    const n = await withStore(k.r.db, (st) =>
      Effect.map(st.sql.unsafe(`SELECT COUNT(*) FROM api_keys WHERE id = 'key_added'`).values, (x) => Number(x[0]?.[0]))
    )
    expect(n).toBe(0)
  })

  // A root with no keys at all has nothing to set a backup's against, so its keys come, and are listed.
  test("a root with no keys takes the backup's", async () => {
    const k = await withKey()
    await withStore(k.r.db, (st) => st.deleteAPIKey(k.id))
    const { report } = await restore(k.file, k.r.dir, true)
    expect(await works(k.r.db, k.secret)).toBe(true)
    oneKey(report.keysActive, change(k.id, "kept", "inference:chat"))
    noKeys(report, "active")
  })

  // On a new root there's nothing to compare either, so what would work is listed with what it can do.
  test("keys on a new root are listed with what they can do", async () => {
    const k = await withKey()
    const bad = await editedBackup(
      k.file,
      `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_rotated_at, scopes)
			VALUES ('key_a', 'all of it', 'lb_a', 'all hash', 'x', 'x', '["inference:chat","inference:embeddings","models:read"]')`,
      `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_rotated_at, scopes)
			VALUES ('key_b_empty', 'empty', 'lb_e', 'empty hash', 'x', 'x', '[]')`,
      `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_rotated_at, revoked_at, scopes)
			VALUES ('key_c_revoked', 'revoked', 'lb_r', 'revoked hash', 'x', 'x', 'x', '["inference:chat"]')`,
      `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_rotated_at, expires_at, scopes)
			VALUES ('key_d_expired', 'expired', 'lb_x', 'expired hash', 'x', 'x', '2001-01-01T00:00:00.000Z', '["inference:chat"]')`
    )
    const rep = await stageReport(bad, join(tempDir(), "target"), false)
    const want: Record<string, string> = {
      key_a: "inference:chat, inference:embeddings, models:read",
      key_b_empty: "no permissions",
      [k.id]: "inference:chat"
    }
    expect(Object.fromEntries(rep.keysActive.map((a) => [a.id, a.why]))).toEqual(want)
    expect(rep.keysActive.length).toBe(3)
    noKeys(rep, "active")
    expect(rep.cautions).toContain(
      "Any key revoked or rotated since this backup was made works again here. Check them afterwards: local-base keys list"
    )
  })

  test("the same keys say no revocations kept", async () => {
    const k = await withKey()
    expect((await stageReport(k.file, k.r.dir, true)).revocationsKept).toBe(0)
  })

  // Naming something that wouldn't change anything is a mistake worth stopping for.
  for (const [name, which] of [
    ["the same key", "same"],
    ["no such key", "none"],
    ["a key revoked and not on root", "revoked"]
  ] as const) {
    test(`naming a key that changes nothing is refused: ${name}`, async () => {
      const k = await withKey()
      let file = k.file
      let id = k.id
      if (which === "none") id = "key_nothing"
      if (which === "revoked") {
        file = await editedBackup(
          k.file,
          `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_rotated_at, revoked_at, scopes)
		VALUES ('key_revoked', 'revoked', 'lb_r', 'revoked hash', 'x', 'x', 'x', '[]')`
        )
        id = "key_revoked"
      }
      const err = await refusedStage(file, k.r.dir, true, [id])
      expect(text(err)).toContain(`--bring-back-key ${id}: there's nothing to bring back.`)
    })
  }

  // With a real id and a mistyped one, the mistake still stops it, and nothing has been done.
  test("a mistyped name stops the rest", async () => {
    const k = await withKey()
    const current = await rotate(k.r, k.id)
    await refusedStage(k.file, k.r.dir, true, [k.id, "key_nothing"])
    expect(await works(k.r.db, current)).toBe(true)
  })

  // Naming a key means choosing between two versions, and one of them can't be seen.
  test("naming a key when this root cannot be read is refused", async () => {
    const k = await withKey()
    unreadable(k.r)
    await refusedStage(k.file, k.r.dir, true, [k.id])
  })

  // When this root can't be read, what would come back is listed as well as cautioned about.
  test("keys are listed when this root cannot be read", async () => {
    const k = await withKey()
    unreadable(k.r)
    const rep = await stageReport(k.file, k.r.dir, true)
    oneKey(rep.keysActive, change(k.id, "kept", "inference:chat"))
    const said = rep.cautions.join("\n")
    expect(said).toContain("can't be read")
    expect(said).toContain("revoked or rotated")
  })

  // A root older than key permissions: everything else is still compared, nothing fails, and the keys are listed.
  test("a root older than key permissions still compares", async () => {
    const k = await withKey()
    const current = await rotate(k.r, k.id)
    await dropScopes(k.r)
    const { report } = await restore(k.file, k.r.dir, true)
    oneKey(report.keysKept, change(k.id, "kept", "rotated"))
    oneKey(report.keysActive, change(k.id, "kept", "inference:chat"))
    expect(await works(k.r.db, k.secret)).toBe(false)
    expect(await works(k.r.db, current)).toBe(true)
    const got = await withStore(k.r.db, (st) => st.resolveAPIKey(current))
    expect(got?.scopes).toEqual(["inference:chat"])
  })

  // A key whose permissions don't read would stop every key working, so a file holding one is refused.
  test("a key whose permissions do not read is refused", async () => {
    const k = await withKey()
    const bad = await editedBackup(k.file, `UPDATE api_keys SET scopes = 'not a list' WHERE id = '${k.id}'`)
    await refusedStage(bad, k.r.dir, true, [])
    expect(await works(k.r.db, k.secret)).toBe(true)
  })

  // The report can name a key and what differs, and holds nothing of the secret either way.
  test("no key list holds a secret, in any kind of report", async () => {
    const k = await withKey()
    const current = await rotate(k.r, k.id)
    const reports: Record<string, () => Promise<Report>> = {
      kept: () => stageReport(k.file, k.r.dir, true),
      "brought back": async () => {
        const s = await ok(stage(k.file, k.r.dir, true, [k.id]))
        s.discard()
        return s.report
      },
      "new root": () => stageReport(k.file, join(tempDir(), "target"), false),
      "held back": async () =>
        stageReport(await addAdminKey(k.file, `["keys:manage"]`), join(tempDir(), "target2"), false)
    }
    for (const [name, get] of Object.entries(reports)) {
      const b = JSON.stringify(await get())
      for (const secret of [
        k.secret,
        current,
        Store.hashKey(k.secret),
        Store.hashKey(current),
        ADMIN_SECRET,
        Store.hashKey(ADMIN_SECRET)
      ]) {
        expect([name, b.includes(secret)]).toEqual([name, false])
      }
    }
  })

  // A dry run looks. It leaves the root's keys as they are, whatever a real restore would do.
  test("staging changes no key on the root", async () => {
    const k = await withKey()
    await rotate(k.r, k.id)
    const before = await row(k.r, k.id)
    await stageReport(k.file, k.r.dir, true)
    expect(await row(k.r, k.id)).toBe(before)
  })

  // Every list comes sorted by id, so two runs read the same.
  test("key lists are in order", async () => {
    const k = await withKey()
    await onRootDB(k.r.db, ...LETTERS.flatMap((l) => [insertKey("kept_" + l), insertKey("named_" + l)]))
    const file = (await create(k.r, false)).output
    const bad = await editedBackup(
      file,
      ...LETTERS.flatMap((l) => [
        `UPDATE api_keys SET name = 'other' WHERE id IN ('kept_${l}', 'named_${l}')`,
        insertKey("out_" + l)
      ])
    )
    await onRootDB(k.r.db, ...LETTERS.map((l) => insertKey("lost_" + l)))
    const s = await ok(
      stage(
        bad,
        k.r.dir,
        true,
        LETTERS.map((l) => "named_" + l)
      )
    )
    s.discard()
    const rep = s.report
    for (const [prefix, list] of [
      ["kept_", rep.keysKept],
      ["named_", rep.keysBroughtBack],
      ["out_", rep.keysLeftOut],
      ["lost_", rep.keysLost]
    ] as const) {
      expect(list.map((x) => x.id)).toEqual(SORTED.map((l) => prefix + l))
    }
  })

  // A key that has expired is compared like any other: the root's expiry stands.
  test("an expired key stays expired", async () => {
    const k = await withKey()
    const past = new Date(Date.now() - 3_600_000).toISOString()
    await onRootDB(k.r.db, `UPDATE api_keys SET expires_at = '${past}' WHERE id = '${k.id}'`)
    const { report } = await restore(k.file, k.r.dir, true)
    expect(await works(k.r.db, k.secret)).toBe(false)
    oneKey(report.keysKept, change(k.id, "kept", "expiry changed"))
  })
})
