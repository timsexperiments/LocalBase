// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the sources may do: transactions_test.go's TestEveryTransactionIsClassified and
 * held_file_test.go's TestOnlyThisFileOpensADatabase, reading the TypeScript sources as Go reads its own.
 */
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join, relative } from "node:path"
import { TRANSACTION_SITES } from "../../src/store/transactions.ts"

const SRC = join(import.meta.dir, "../../src")

const sources = (dir: string): Array<string> =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name)
    if (e.isDirectory()) return sources(p)
    return e.name.endsWith(".ts") ? [p] : []
  })

/** A file's top-level declarations, by name, with their text. */
const declarations = (text: string): Array<{ readonly name: string; readonly body: string }> => {
  const out: Array<{ name: string; body: string }> = []
  for (const line of text.split("\n")) {
    const m = /^(?:export )?(?:const|function|class|let) ([A-Za-z0-9_]+)/.exec(line)
    if (m?.[1] !== undefined) out.push({ name: m[1], body: "" })
    const last = out[out.length - 1]
    if (last !== undefined) last.body += line + "\n"
  }
  return out
}

describe("transactions", () => {
  // A writable store begins every transaction BEGIN IMMEDIATE, so a read that doesn't need one queues
  // behind writers. Each goes through transaction(), naming a site with what it is for.
  test("every transaction is classified", () => {
    const seen = new Set<string>()
    for (const file of sources(SRC)) {
      const where = relative(SRC, file)
      const text = fs.readFileSync(file, "utf8")
      if (where !== join("store", "transactions.ts")) {
        expect([where, /\bwithTransaction\b/.test(text)]).toEqual([where, false])
      }
      for (const m of text.matchAll(/\btransaction\(\s*[A-Za-z0-9_.]+,\s*(?:"([^"]*)")?/g)) {
        if (where === join("store", "transactions.ts")) continue
        const site = m[1] ?? "(not a literal)"
        seen.add(site)
        expect([where, site, TRANSACTION_SITES[site] !== undefined]).toEqual([where, site, true])
      }
    }
    // The other sites are for units not yet ported (auth, usage), listed as Go lists them.
    for (const site of Object.keys(TRANSACTION_SITES).filter((s) => s.startsWith("store."))) {
      expect([site, seen.has(site)]).toEqual([site, true])
    }
  })
})

describe("opens", () => {
  // Each function in the store that opens a file directly, and why it isn't a database, or is the one
  // place that may. A new one fails until someone has read heldFile.ts.
  const OPENS_ALLOWED: Record<string, string> = {
    "heldFile.ts:holdFile": "the shared descriptor",
    "heldFile.ts:readFile": "the shared descriptor's fallback, with no store holding the file",
    "handle.ts:makePrivate": "O_EXCL: it opens only a file that didn't exist",
    "walFiles.ts:readOwner": "the owner file",
    "walFiles.ts:writeOwner": "the owner file",
    "walFiles.ts:holdStage": "a lock file in a copy's folder",
    "walFiles.ts:stageOwnerGone": "a lock file in a copy's folder",
    "walFiles.ts:copyPrivate": "the copy being written, in a private folder"
  }
  const OPEN = /\b(?:fs\.)?(?:openSync|readFileSync|writeFileSync|createReadStream|createWriteStream)\(|Bun\.file\(/

  // One close of a descriptor on the database ends this process's locks, so raw opens are read for here.
  test("only the store's own files open a database", () => {
    const seen = new Set<string>()
    for (const file of sources(join(SRC, "store"))) {
      const base = relative(join(SRC, "store"), file)
      for (const d of declarations(fs.readFileSync(file, "utf8"))) {
        if (!OPEN.test(d.body)) continue
        const where = `${base}:${d.name}`
        seen.add(where)
        expect([where, OPENS_ALLOWED[where] !== undefined]).toEqual([where, true])
      }
    }
    for (const where of Object.keys(OPENS_ALLOWED)) expect([where, seen.has(where)]).toEqual([where, true])
  })

  // Every other module's opens are read for anything naming the database. That's by name, so an open of
  // a path that reached the database under another name isn't seen.
  test("nothing else opens what looks like the database", () => {
    for (const file of sources(SRC)) {
      const where = relative(SRC, file)
      if (where.startsWith("store")) continue
      for (const [i, line] of fs.readFileSync(file, "utf8").split("\n").entries()) {
        if (!OPEN.test(line)) continue
        const names = /\bdbPath\b|\bdatabase\b|local-base\.db|\.db\b/.test(line)
        expect([`${where}:${i + 1}`, names]).toEqual([`${where}:${i + 1}`, false])
      }
    }
  })
})
