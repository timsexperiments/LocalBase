// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Exercise the compiled CLI with a disposable Windows profile, including a cold restart. */
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"

if (process.platform !== "win32") throw Error("This test needs a Windows host")
const exe = resolve(process.argv[2] ?? "dist/local-base.exe")
const base = mkdtempSync(join(tmpdir(), "LocalBase test #"))
const env = { ...process.env, LOCALAPPDATA: base, LOCALBASE_ROOT: "", LOCALBASE_API_KEY: crypto.randomUUID() }
const port = 27163
const url = "http://127.0.0.1:" + port
const run = (...args: string[]) => Bun.spawnSync([exe, "--non-interactive", ...args], { env, timeout: 30000 })
try {
  const init = run("init")
  assert.equal(init.exitCode, 0, init.stderr.toString())
  const root = join(base, "LocalBase", "data")
  assert(existsSync(join(root, "local-base.db")))
  const doctor = run("doctor")
  assert.equal(doctor.exitCode, 0, doctor.stderr.toString())
  assert(!doctor.stdout.toString().includes("Could not read"))
  const secret = "hf_SMOKE_PLANTED"
  const saved = run("configure", "--hf-token", secret)
  assert.equal(saved.exitCode, 0, saved.stderr.toString())
  for (const f of readdirSync(root, { recursive: true, withFileTypes: true }))
    if (f.isFile()) assert(!readFileSync(join(f.parentPath, f.name)).includes(secret), f.name + " holds the token")
  const keys = join(base, "LocalBase", "keys")
  assert.equal(readdirSync(keys).length, 1)
  const key = join(keys, readdirSync(keys)[0]!)
  const secretsStatus = () => JSON.parse(run("--json", "secrets", "status").stdout.toString()).data
  assert.deepEqual(secretsStatus(), {
    encrypted: 1,
    asText: [],
    oldText: false,
    unreadFiles: [],
    problem: "",
    unreadable: []
  })
  const icacls = (...args: string[]) => assert.equal(Bun.spawnSync(["icacls.exe", key, ...args]).exitCode, 0)
  icacls("/grant", "*S-1-1-0:R")
  assert.match(secretsStatus().problem, /Other users can reach/)
  icacls("/remove", "*S-1-1-0")
  assert.equal(secretsStatus().problem, "")
  const shared = join(base, "shared")
  mkdirSync(shared)
  const grant = Bun.spawnSync(["icacls.exe", shared, "/grant", "*S-1-1-0:(OI)(CI)R"])
  assert.equal(grant.exitCode, 0, grant.stderr.toString())
  const rejected = run("--root", shared, "init")
  assert.notEqual(rejected.exitCode, 0)
  assert.match(rejected.stderr.toString(), /permissions are not private/)
  for (let i = 0; i < 2; i++) {
    const child = Bun.spawn([exe, "--non-interactive", "serve", "--host", "127.0.0.1", "--port", String(port)], {
      env,
      stdout: "ignore",
      stderr: "ignore"
    })
    try {
      let ready = false
      for (let attempt = 0; attempt < 100; attempt++) {
        assert.equal(child.exitCode, null, "Gateway exited before readiness")
        const response = await fetch(url + "/health", { signal: AbortSignal.timeout(1000) }).catch(() => undefined)
        if (response?.ok) {
          ready = true
          break
        }
        await Bun.sleep(150)
      }
      assert(ready, "Gateway did not start")
      assert.equal((await fetch(url + "/v1/models")).status, 401)
      const models = await fetch(url + "/v1/models", { headers: { Authorization: "Bearer " + env.LOCALBASE_API_KEY } })
      assert.equal(models.status, 200)
      assert(Array.isArray(((await models.json()) as { data: unknown }).data))
      const page = await fetch(url + "/app/welcome", { headers: { Accept: "text/html" }, redirect: "manual" })
      assert.equal(page.status, 401)
      assert(page.headers.get("content-type")?.includes("text/html"))
      const login = await fetch(url + "/app/login", { headers: { Accept: "text/html" } })
      assert([200, 401, 403].includes(login.status), String(login.status))
      assert(login.headers.get("content-type")?.includes("text/html"))
      assert.match(await login.text(), /LocalBase/i)
      assert.equal(child.exitCode, null)
    } finally {
      child.kill()
      await child.exited
    }
  }
  if (process.argv.includes("--service")) {
    const service = (...args: string[]) => run("--root", root, ...args)
    try {
      for (const action of ["start", "status", "restart", "status", "stop"]) {
        const result = service(action)
        assert.equal(result.exitCode, 0, action + " " + result.stderr.toString())
      }
    } finally {
      const removed = service("uninstall", "--yes")
      assert.equal(removed.exitCode, 0, removed.stderr.toString())
    }
    console.log("Per-user task lifecycle and removal passed")
  }
  console.log("Windows initialization, private ACL, encrypted secrets, SQLite, restart, UI and authentication passed")
} finally {
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
