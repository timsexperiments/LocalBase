// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** No request costs the gateway the shared lock by which another process knows its database is in use. */
import { afterAll, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import { PERMISSIONS } from "../../../src/auth/auth.ts"
import { LOCAL_PATH_IMPORTS_KEY } from "../../../src/store/settings.ts"
import * as Store from "../../../src/store/store.ts"
import { cleanupStack } from "../../fixture.ts"
import { newGateway } from "../gatewaytest.ts"
import { askForTheLock } from "./lockasker.ts"
import { gatewayPatterns, matrixPaths, uiPatterns } from "./matrix.ts"

const cleanup = cleanupStack()
afterAll(cleanup.run)

/** Another process, which reports what it hears when it asks for the database. */
const lockAsker = (path: string) => {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "lockasker.ts"), path], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit"
  })
  cleanup.add(() => proc.kill())
  const answers = proc.stdout.pipeThrough(new TextDecoderStream()).getReader()
  return async () => {
    proc.stdin.write("ask\n")
    proc.stdin.flush()
    return (await answers.read()).value?.trim()
  }
}

test("the lock is granted with nothing attached", async () => {
  const path = join(cleanup.dir("lb-dblock-"), "local-base.db")
  await Effect.runPromise(Effect.flatMap(Store.open(path), (store) => store.close))
  expect(askForTheLock(path)).toBe("granted")
})

test("every route and page leaves the lock as it was", async () => {
  const hub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("{}", { status: 404 }) })
  const before = { ...process.env }
  Object.assign(process.env, { HF_ENDPOINT: `http://127.0.0.1:${hub.port}`, HF_TOKEN: "" })
  cleanup.add(() => {
    for (const name of ["HF_ENDPOINT", "HF_TOKEN"]) {
      if (before[name] === undefined) delete process.env[name]
      else process.env[name] = before[name]
    }
    return hub.stop(true)
  })
  const g = await newGateway({ fake: true, whole: true, withLibrary: true })
  const key = { Authorization: "Bearer " + (await g.key(...PERMISSIONS)) }
  const page = await g.localSession()
  const asked = lockAsker(g.root.db)
  expect(await asked()).toBe("refused")
  const requests = [
    ...[...matrixPaths(gatewayPatterns()).keys()].flatMap((p) => [["GET", p, key] as const, ["POST", p, key] as const]),
    ...[...matrixPaths(uiPatterns()).keys()].map((p) => ["GET", p, page] as const)
  ]
  let answered = 0
  for (const [method, path, headers] of requests) {
    const signal = AbortSignal.timeout(5000)
    const body = method === "POST" ? "{}" : undefined
    const status = await g.send(method, path, { headers, body, signal }).then(
      (r) => r.status,
      () => 0
    )
    if (![0, 401, 403, 404, 405].includes(status)) answered++
    expect([method, path, await asked()]).toEqual([method, path, "refused"])
  }
  expect(answered).toBeGreaterThanOrEqual(60)
}, 60_000)

test("importing the database is refused before it is opened, naming only the file", async () => {
  const g = await newGateway({ withLibrary: true })
  await Effect.runPromise(g.store.setSetting(LOCAL_PATH_IMPORTS_KEY, "on"))
  const token = await g.key("models:manage")
  const { db } = g.root
  const folder = cleanup.dir("lb-dblock-")
  const link = join(folder, "m\x1b[2Jx.gguf")
  fs.symlinkSync(db, link)
  const asked = lockAsker(db)
  for (const source of [db, db + "-wal", db + "-shm", link]) {
    expect(fs.existsSync(source)).toBe(true)
    for (const action of ["resolve", "start"]) {
      const { status, error } = await g.post(
        "/_localbase/model-imports",
        { action, source, task: "chat", id: "x" },
        token
      )
      expect([source, status, error.code, await asked()]).toEqual([source, 400, "import_unresolved", "refused"])
      expect(error.message).toContain("is part of LocalBase's own database")
      expect(error.message).not.toContain(folder)
      expect(error.message).not.toContain("\x1b")
    }
  }
})
