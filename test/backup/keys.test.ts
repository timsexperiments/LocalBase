// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a restore does with the keys of the root it replaces. */
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { DEFAULT_KEY_SCOPES, PERMISSIONS } from "../../src/auth/auth.ts"
import type { KeyChange, Report } from "../../src/backup/report.ts"
import { beyondRequests } from "../../src/backup/restoreCompare.ts"
import { hashKey } from "../../src/store/store.ts"
import { cleanUpAfterAll, KEPT_KEY, ok, refusalOf, reportOf, restored, type Scene, works } from "./helpers.ts"
import { HEAVY_WORK_MS } from "../timeouts.ts"

setDefaultTimeout(HEAVY_WORK_MS)

cleanUpAfterAll()

const NEW_SECRET = "lb_the-secret-the-key-was-rotated-to"
const ADMIN_SECRET = "lb_the-secret-of-a-key-a-file-planted"
const OTHER_SECRET = "lb_the-secret-of-another-key"

const setKey = (column: string, value: string) => `UPDATE api_keys SET ${column} = ${value} WHERE id = '${KEPT_KEY}'`
const ROTATED = setKey("key_hash", `'${hashKey(NEW_SECRET)}'`)
const REVOKED = setKey("revoked_at", "'2026-11-02T00:00:00.000Z'")
const REMOVED = `DELETE FROM api_keys WHERE id = '${KEPT_KEY}'`

const addKey = (name: string, secret: string, scopes = '["inference:chat"]', more: Record<string, string> = {}) => {
  const columns = { id: `key_${name}`, name, prefix: "p", key_hash: hashKey(secret), created_at: "x", scopes, ...more }
  const all = { last_rotated_at: "x", ...columns }
  return `INSERT INTO api_keys (${Object.keys(all).join(", ")}) VALUES ('${Object.values(all).join("', '")}')`
}
const ADMIN = addKey("admin", ADMIN_SECRET, '["inference:chat","keys:manage","access:manage"]')
const OTHER = addKey("other", OTHER_SECRET)

type Lists = Partial<
  Record<
    "keysKept" | "keysLeftOut" | "keysBroughtBack" | "keysLost" | "keysActive" | "keysHeldBack",
    Array<Array<string>>
  >
>

const NO_KEYS: Required<Lists> = {
  keysKept: [],
  keysLeftOut: [],
  keysBroughtBack: [],
  keysLost: [],
  keysActive: [],
  keysHeldBack: []
}

const said = (keys: ReadonlyArray<KeyChange>) => keys.map((k) => [k.name, k.why])
const lists = (r: Report) =>
  Object.fromEntries(Object.keys(NO_KEYS).map((k) => [k, said(r[k as keyof typeof NO_KEYS])]))

type Secret = "old" | "new" | "admin" | "other"
type Case = readonly [name: string, scene: Scene, says: Lists, working: ReadonlyArray<Secret>]

const beyond = "access:manage, keys:manage"

const cases: ReadonlyArray<Case> = [
  ["the same keys", {}, {}, ["old"]],
  ["a rotated key", { root: [ROTATED] }, { keysKept: [["kept", "rotated"]] }, ["new"]],
  [
    "a rotated key, named",
    { root: [ROTATED], bringBack: [KEPT_KEY] },
    { keysBroughtBack: [["kept", "rotated"]] },
    ["old"]
  ],
  [
    "two rotated keys, one of them named",
    {
      both: [OTHER],
      root: [ROTATED, `UPDATE api_keys SET key_hash = 'x' WHERE name = 'other'`],
      bringBack: [KEPT_KEY]
    },
    { keysKept: [["other", "rotated"]], keysBroughtBack: [["kept", "rotated"]] },
    ["old"]
  ],
  ["a revoked key", { root: [REVOKED] }, { keysKept: [["kept", "revoked"]] }, []],
  [
    "a revoked key, named",
    { root: [REVOKED], bringBack: [KEPT_KEY] },
    { keysBroughtBack: [["kept", "revoked on this root, and would work again"]] },
    ["old"]
  ],
  ["a key revoked in both", { root: [REVOKED], file: [setKey("revoked_at", "'2001-01-01T00:00:00.000Z'")] }, {}, []],
  [
    "a key removed since, and one made since",
    { root: [REMOVED, OTHER] },
    { keysLeftOut: [["kept", "inference:chat"]], keysLost: [["other", ""]] },
    []
  ],
  [
    "a key removed since, named",
    { root: [REMOVED, OTHER], bringBack: [KEPT_KEY] },
    { keysBroughtBack: [["kept", "this root doesn't have it"]], keysLost: [["other", ""]] },
    ["old"]
  ],
  [
    "a key made and revoked since",
    { root: [addKey("other", OTHER_SECRET, "[]", { revoked_at: "2026-11-02T00:00:00.000Z" })] },
    {},
    ["old"]
  ],
  [
    "an admin key the root never had",
    { file: [ADMIN] },
    { keysLeftOut: [["admin", "inference:chat, keys:manage, access:manage"]] },
    ["old"]
  ],
  [
    "an admin key the root never had, named",
    { file: [ADMIN], bringBack: ["key_admin"] },
    { keysBroughtBack: [["admin", "this root doesn't have it"]] },
    ["old", "admin"]
  ],
  ["a root with no keys", { root: [REMOVED] }, { keysActive: [["kept", "inference:chat"]] }, ["old"]],
  ...(["a new root", "a broken root"] as const).map((onto): Case => {
    const says = { keysHeldBack: [["admin", beyond]], keysActive: [["kept", "inference:chat"]] }
    return [`an admin key, onto ${onto}`, { onto, file: [ADMIN] }, says, ["old"]]
  }),
  [
    "an admin key, onto a root with no keys",
    { root: [REMOVED], file: [ADMIN] },
    { keysHeldBack: [["admin", beyond]], keysActive: [["kept", "inference:chat"]] },
    ["old"]
  ],
  [
    "an admin key, onto a broken root, named",
    { onto: "a broken root", file: [ADMIN], bringBack: ["key_admin"] },
    {
      keysBroughtBack: [["admin", `can do ${beyond}`]],
      keysActive: [
        ["admin", "inference:chat, keys:manage, access:manage"],
        ["kept", "inference:chat"]
      ]
    },
    ["old", "admin"]
  ],
  [
    "a revoked admin key, onto a new root",
    { onto: "a new root", file: [addKey("admin", ADMIN_SECRET, '["keys:manage"]', { revoked_at: "x" })] },
    { keysActive: [["kept", "inference:chat"]] },
    ["old"]
  ],
  [
    "keys with every kind of permission and state, onto a new root",
    {
      onto: "a new root",
      file: [
        addKey("a", "a", '["inference:chat","inference:embeddings","models:read"]'),
        addKey("b", "b", "[]"),
        addKey("c", "c", '["inference:chat"]', { revoked_at: "x" }),
        addKey("d", "d", '["inference:chat"]', { expires_at: "2001-01-01T00:00:00.000Z" })
      ]
    },
    {
      keysActive: [
        ["a", "inference:chat, inference:embeddings, models:read"],
        ["b", "no permissions"],
        ["kept", "inference:chat"]
      ]
    },
    ["old"]
  ]
]

describe("the keys that work after a restore, and what the report says of them", () => {
  test.each(cases)("%s", async (_, scene, says, working) => {
    const { report, db, secret } = await restored(scene)
    expect(lists(report)).toEqual({ ...NO_KEYS, ...says })
    const secrets = { old: secret, new: NEW_SECRET, admin: ADMIN_SECRET, other: OTHER_SECRET }
    const now = []
    for (const [name, raw] of Object.entries(secrets)) if (await works(db, raw)) now.push(name)
    expect(now).toEqual([...working])
    const printed = JSON.stringify(report)
    for (const raw of Object.values(secrets)) {
      expect(printed).not.toContain(raw)
      expect(printed).not.toContain(hashKey(raw))
    }
  })

  test.each([
    ["key_hash", "'another hash'", "rotated"],
    ["prefix", "'lb_other'", "rotated"],
    ["last_rotated_at", "'2001-01-01T00:00:00.000Z'", "rotated"],
    ["scopes", `'["keys:manage"]'`, "permissions changed"],
    ["expires_at", "'2099-01-01T00:00:00.000Z'", "expiry changed"],
    ["name", "'another name'", "renamed"],
    ["revoked_at", "'2001-01-01T00:00:00.000Z'", "revoked in this backup and not on this root"]
  ])("a file that differs only in a key's %s changes nothing about it", async (column, value, why) => {
    const { report, db, secret } = await restored({ file: [setKey(column, value)] })
    expect(said(report.keysKept)).toEqual([["kept", why]])
    expect(report.revocationsKept).toBe(0)
    expect(await works(db, secret)).toBe(true)
    expect(said((await reportOf({ file: [setKey(column, value)], root: [setKey(column, value)] })).keysKept)).toEqual(
      []
    )
  })

  test("everything that differs is said, a revocation first", async () => {
    const report = await reportOf({
      root: [REVOKED],
      file: [ROTATED, setKey("scopes", `'["keys:manage"]'`), setKey("name", "'y'")]
    })
    expect(said(report.keysKept)).toEqual([["kept", "revoked, rotated, permissions changed, renamed"]])
    expect(report.revocationsKept).toBe(1)
  })

  test("a held-back key comes back by name in a later restore", async () => {
    const { db, stageAgain, secret } = await restored({ onto: "a new root", file: [ADMIN] })
    expect(await works(db, ADMIN_SECRET)).toBe(false)
    await ok((await ok(stageAgain(["key_admin"]))).commit())
    expect([await works(db, ADMIN_SECRET), await works(db, secret)]).toEqual([true, true])
  })

  test("every list is in order of id", async () => {
    const letters = ["c", "a", "b"]
    const sorted = [...letters].sort()
    const prefixed = (prefix: string) => sorted.map((l) => `key_${prefix}${l}`)
    const report = await reportOf({
      both: letters.flatMap((l) => [addKey(`kept_${l}`, `1${l}`), addKey(`named_${l}`, `2${l}`)]),
      root: letters.map((l) => addKey(`lost_${l}`, `3${l}`)),
      file: [
        `UPDATE api_keys SET prefix = 'q' WHERE id != '${KEPT_KEY}'`,
        ...letters.map((l) => addKey(`out_${l}`, `4${l}`))
      ],
      bringBack: letters.map((l) => `key_named_${l}`)
    })
    const ids = (keys: ReadonlyArray<KeyChange>) => keys.map((k) => k.id)
    expect([report.keysKept, report.keysBroughtBack, report.keysLeftOut, report.keysLost].map(ids)).toEqual(
      ["kept_", "named_", "out_", "lost_"].map(prefixed)
    )
  }, 30_000)
})

test("only the permissions to make requests aren't held back", () => {
  const heldBack = (scopes: string) =>
    beyondRequests({ name: "", prefix: "", hash: "", rotated: "", scopes, expires: undefined, revoked: undefined })
  for (const scope of [...PERMISSIONS, "something:new", "*"]) {
    expect([scope, heldBack(`["${scope}"]`)]).toEqual([scope, DEFAULT_KEY_SCOPES.includes(scope) ? [] : [scope]])
  }
  expect(heldBack("not a list")).toEqual(["not a list"])
})

describe("a restore is refused", () => {
  test.each<[string, Scene, string]>([
    ["naming a key that is the same", { bringBack: [KEPT_KEY] }, `--bring-back-key ${KEPT_KEY}: there's nothing to`],
    ["naming a key nobody has", { bringBack: ["key_none"] }, "--bring-back-key key_none: there's nothing to"],
    [
      "naming a key the backup revoked",
      { bringBack: ["key_other"], file: [addKey("other", "x", "[]", { revoked_at: "x" })] },
      "--bring-back-key key_other: there's nothing to"
    ],
    ["mistyping one of two names", { root: [ROTATED], bringBack: [KEPT_KEY, "key_none"] }, "key_none"],
    ["naming a key a broken root may have", { onto: "a broken root", bringBack: [KEPT_KEY] }, KEPT_KEY],
    ["with permissions that can't be read", { file: [setKey("scopes", "'not a list'")] }, "can't be read"]
  ])("%s", async (_, scene, says) => {
    expect(await refusalOf(scene)).toContain(says)
  })
})

test.each([
  ["a new root", "Any key revoked or rotated since this backup was made works again here"],
  ["a broken root", "can't be read"]
] as const)("onto %s, a caution says revoked keys may work again", async (onto, says) => {
  expect((await reportOf({ onto })).cautions.join("\n")).toContain(says)
})
