// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * database_lock_test.go: a store's shared lock is how another process knows it's attached. Closing
 * any descriptor on the database ends all of this process's locks on it, whatever opened it, so
 * nothing a route does may open that file outside the store. These ask from another process.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { issueLocalLink, LOCAL_COOKIE, LOCAL_ONCE_PATH } from "../../../src/auth/local.ts"
import { PERMISSIONS } from "../../../src/auth/auth.ts"
import { responseCookies } from "../../../src/auth/web.ts"
import { LOCAL_PATH_IMPORTS_KEY } from "../../../src/store/localSchema.ts"
import * as Store from "../../../src/store/store.ts"
import { type Gateway, newGateway } from "../gatewaytest.ts"
import { askForTheLock } from "./lockasker.ts"
import { gatewayPatterns, matrixPaths, newMatrix, uiPatterns } from "./matrix.ts"

const dirs: Array<string> = []
const askers: Array<{ kill(): void }> = []
afterAll(() => {
  for (const a of askers.splice(0)) a.kill()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const scratch = () => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-dblock-")))
  dirs.push(d)
  return d
}

/** newLockAsker: the other process, asking about path whenever told to. */
const newLockAsker = (path: string) => {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "lockasker.ts"), path], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit"
  })
  askers.push(proc)
  const reader = proc.stdout.getReader()
  let buffered = ""
  const line = async (): Promise<string> => {
    for (;;) {
      const nl = buffered.indexOf("\n")
      if (nl >= 0) {
        const l = buffered.slice(0, nl)
        buffered = buffered.slice(nl + 1)
        return l
      }
      const r = await reader.read()
      if (r.done) return "the asker ended"
      buffered += new TextDecoder().decode(r.value)
    }
  }
  return {
    /** Fails if another process could now take the database, and says what had just happened. */
    mustBeRefused: async (after: string) => {
      proc.stdin.write("ask\n")
      proc.stdin.flush()
      expect([after, (await line()).trim()]).toEqual([after, "refused"])
    }
  }
}

// The control: "refused" only means something if it can be granted.
test("the lock is granted with nothing attached", async () => {
  const path = join(scratch(), "local-base.db")
  const st = await Effect.runPromise(Store.open(path))
  await Effect.runPromise(st.close)
  expect(askForTheLock(path)).toBe("granted")
})

/** A local Hugging Face that has nothing: nothing a route does reaches the network. */
const withLocalHub = async (f: () => Promise<void>) => {
  const hub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("{}", { status: 404 }) })
  const before = { endpoint: process.env["HF_ENDPOINT"], token: process.env["HF_TOKEN"] }
  process.env["HF_ENDPOINT"] = `http://127.0.0.1:${hub.port}`
  process.env["HF_TOKEN"] = ""
  try {
    await f()
  } finally {
    if (before.endpoint === undefined) delete process.env["HF_ENDPOINT"]
    else process.env["HF_ENDPOINT"] = before.endpoint
    if (before.token === undefined) delete process.env["HF_TOKEN"]
    else process.env["HF_TOKEN"] = before.token
    hub.stop(true)
  }
}

// Every route, each answered and then asked about, so a failure names the route.
describe("no route costs the gateway its lock", () => {
  test("the API", async () => {
    await withLocalHub(async () => {
      const g = await newGateway({ fake: true, whole: true, withLibrary: true })
      const key = await g.key(...PERMISSIONS)
      const asker = newLockAsker(g.root.db)
      await asker.mustBeRefused("opening")
      let answered = 0
      for (const path of matrixPaths(gatewayPatterns()).keys()) {
        for (const method of ["GET", "POST"]) {
          try {
            const res = await g.fetch(path, {
              method,
              token: key,
              headers: { "Content-Type": "application/json" },
              ...(method === "POST" ? { body: "{}" } : {}),
              signal: AbortSignal.timeout(5000) // some routes stream
            })
            await res.arrayBuffer().catch(() => undefined)
            if (![401, 403, 404, 405].includes(res.status)) answered++
          } catch {
            // a stream cut at the timeout
          }
          await asker.mustBeRefused(`${method} ${path}`)
        }
      }
      // Far fewer than the routes there are means the walk stops at the door.
      expect(answered).toBeGreaterThanOrEqual(40)
    })
  }, 120_000)

  test("the pages", async () => {
    const m = await newMatrix()
    const cookie = await localCookie(m.g)
    const signedIn = { Cookie: cookie, "X-Localbase-Ui": "1", Origin: m.g.url, "Sec-Fetch-Site": "same-origin" }
    const asker = newLockAsker(m.g.root.db)
    await asker.mustBeRefused("opening")
    let answered = 0
    for (const path of matrixPaths(uiPatterns()).keys()) {
      if ((await m.raw("GET", path, "", signedIn, "")).status === 200) answered++
      await asker.mustBeRefused("GET " + path)
    }
    expect(answered).toBeGreaterThanOrEqual(20)
  }, 120_000)
})

/** A local session's cookie, signed in with a new link. */
const localCookie = async (g: Gateway): Promise<string> => {
  const token = await Effect.runPromise(issueLocalLink(g.store.sql))
  const resp = await g.fetch(LOCAL_ONCE_PATH, {
    method: "POST",
    body: new URLSearchParams({ token }).toString(),
    headers: { Origin: g.url, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/x-www-form-urlencoded" }
  })
  const c = responseCookies(resp).find((c) => c.name === LOCAL_COOKIE)
  if (c === undefined) throw new Error(`no session cookie: ${resp.status}`)
  return `${c.name}=${c.value}`
}

/** An import gateway: the library, local path imports allowed, and a key with every permission. */
const importGateway = async () => {
  const g = await newGateway({ fake: true, withLibrary: true })
  await Effect.runPromise(g.store.setSetting(LOCAL_PATH_IMPORTS_KEY, "on"))
  return { g, key: await g.key(...PERMISSIONS) }
}

const importAction = async (g: Gateway, key: string, action: string, source: string) => {
  const res = await g.fetch("/_localbase/model-imports", {
    method: "POST",
    token: key,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, source, task: "chat", id: "x" })
  })
  return { status: res.status, body: await res.text() }
}

// Asking to import the database is refused before it's opened, because opening it is what would cost
// the lock.
test("importing the database leaves its lock", async () => {
  const { g, key } = await importGateway()
  await Effect.runPromise(g.store.setSetting("database-lock-test", "so there's a -wal"))
  const db = g.root.db
  const link = join(scratch(), "m.gguf")
  fs.symlinkSync(db, link)
  const asker = newLockAsker(db)
  await asker.mustBeRefused("opening")
  for (const source of [db, db + "-wal", db + "-shm", link]) {
    expect(fs.existsSync(source)).toBe(true) // or this would test nothing
    for (const action of ["resolve", "start"]) {
      const r = await importAction(g, key, action, source)
      expect([action, source, r.status, r.body.includes("import_unresolved"), r.body.includes("own database")]).toEqual(
        [action, source, 400, true, true]
      )
      await asker.mustBeRefused(`${action} of ${source}`)
    }
  }
})

// The name in a refusal is the file's, never its folder, escaped as every import error is.
test("a refusal names only the file, and escapes it", async () => {
  const { g, key } = await importGateway()
  const folder = scratch()
  const link = join(folder, "m\x1b[2Jx\n.gguf")
  fs.symlinkSync(g.root.db, link)
  const r = await importAction(g, key, "resolve", link)
  const e = (JSON.parse(r.body) as { error?: { message?: string; code?: string } }).error ?? {}
  expect([r.status, e.code, e.message]).toEqual([
    400,
    "import_unresolved",
    "mx\n.gguf is part of LocalBase's own database, so it can't be imported."
  ])
  expect(e.message).not.toContain(folder)
})
