// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Stored secrets are encrypted, on a new root and on one from before, whatever interrupts it. */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect, Logger } from "effect"
import { TestClock } from "effect/testing"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadProfiles, saveProfile } from "../../src/acquire/profiles.ts"
import { loadAccess, saveAccess } from "../../src/auth/access.ts"
import { loadEmail, saveEmail } from "../../src/auth/email.ts"
import { importKey, isSealed, seal, unseal } from "../../src/secrets/envelope.ts"
import { encryptFiles } from "../../src/secrets/files.ts"
import { createKey, keyPlace, losesKey, publishOnce } from "../../src/secrets/keyfile.ts"
import { encryptFilesLater, forgetLost, logSecrets, secretsNotices, secretsStatus } from "../../src/secrets/status.ts"
import { vaultOf } from "../../src/secrets/vault.ts"
import * as Store from "../../src/store/store.ts"
import * as Tools from "../../src/store/tools.ts"
import { afterTest, tempDir } from "../tempDirs.ts"
import { home, type Home, keyFiles, leaks, older, plantDatabase, plantFiles, SECRETS, TOOL_ID } from "./helpers.ts"

/** Every planted secret, read as LocalBase reads it to use it. */
const used = async (h: Home) => ({
  ...(await h.store((st) =>
    Effect.gen(function* () {
      const { hfToken, otelHeaders } = yield* st.loadConfig()
      return { hf: hfToken, otel: otelHeaders, tool: (yield* Tools.toolServers(st, "me", TOOL_ID))[0]?.secret }
    })
  )),
  oidc: (await h.run(loadAccess(h.root)))?.provider.registrations.find((r) => r.id === "idp")?.clientAuthentication
    ?.clientSecret,
  smtp: (await h.run(loadEmail(h.root)))?.authentication.password,
  header: (await h.run(loadProfiles(h.root))).get("corp")?.headers["X-Token"]
})
const status = (h: Home) => h.store((st) => secretsStatus(h.root, st))
const names = ["Hugging Face token", "OTLP headers", `tool server secret (${TOOL_ID})`]
const allNames = [...names, "OIDC client secret (idp)", "SMTP password", "download credential (corp)"]

/** A root from before with every secret encrypted. */
const converted = async (env: Record<string, string> = {}) => {
  const h = older(env)
  await h.store(() => Effect.void)
  await h.run(encryptFiles(h.root))
  return h
}

describe("no file of a root holds a secret as text", () => {
  test("on a new root, while its database is open and after", async () => {
    const h = home()
    const source = older()
    const config = await source.store((st) => st.loadConfig())
    await h.store((st) =>
      Effect.gen(function* () {
        yield* st.saveConfig({ ...config, root: h.root })
        const fields = {
          name: "n",
          address: "https://n.example/mcp",
          ownNetwork: false,
          header: "",
          secret: SECRETS.tool
        }
        const me = { id: "me", issuer: "", subject: "", email: "" }
        yield* Tools.addToolServer(st, me, TOOL_ID, fields, { tools: [], leftOut: 0 })
        expect(fs.statSync(h.db + "-wal").size).toBeGreaterThan(0)
        expect(leaks(h.root)).toEqual([])
      })
    )
    await h.run(saveAccess(h.root, (await source.run(loadAccess(source.root)))!))
    await h.run(saveEmail(h.root, (await source.run(loadEmail(source.root)))!))
    await h.run(saveProfile(h.root, (await source.run(loadProfiles(source.root))).get("corp")!))
    expect(leaks(h.root)).toEqual([])
    expect(await used(h)).toEqual(SECRETS)
    expect((await status(h)).encrypted).toBe(6)
  })

  test("after converting one from before, free pages and -wal too", async () => {
    const h = older()
    const inDatabase = () => leaks(h.root).filter((l) => l.startsWith("local-base.db"))
    expect(inDatabase().length).toBe(3)
    await h.store((st) =>
      Effect.sync(() => {
        expect(inDatabase()).toEqual([])
        void st
      })
    )
    expect(inDatabase()).toEqual([])
    // The files wait, so that an updater can put the version before back.
    expect(leaks(h.root).length).toBe(3)
    expect(await used(h)).toEqual(SECRETS)
    const said = secretsNotices(await status(h)).join()
    expect(said).toContain("Not encrypted yet: OIDC client secret (idp)")
    expect(said).toContain("The gateway does it, 10 minutes after its first start.")
    await h.run(encryptFiles(h.root))
    expect(leaks(h.root)).toEqual([])
    expect(await used(h)).toEqual(SECRETS)
    expect(secretsNotices(await status(h))).toEqual([])
  })

  test("a reader that keeps old pages in use only puts the rewrite off to the next open", async () => {
    const h = older()
    const reader = new Database(h.db)
    reader.run("BEGIN")
    reader.query("SELECT hf_token FROM config").all()
    await h.store((st) => Effect.map(st.sql`SELECT * FROM secret_storage`, (rows) => expect(rows).toEqual([])))
    expect(secretsNotices(await status(h)).join()).toContain("may still hold the old text")
    reader.run("COMMIT")
    reader.close()
    expect(secretsNotices(await status(h)).join()).not.toContain("old text")
    expect((await h.store((st) => st.loadConfig())).hfToken).toBe(SECRETS.hf)
    expect(leaks(h.root).filter((l) => l.startsWith("local-base.db"))).toEqual([])
  }, 30_000)

  const filesAsText = (h: Home) => leaks(h.root).filter((l) => l.includes(".json")).length
  /** Runs a gateway's wait for the files, on a clock of its own. */
  const gateway = <A>(h: Home, f: Effect.Effect<A, unknown>) =>
    h.run(
      Effect.gen(function* () {
        const st = yield* Effect.acquireRelease(Store.open(h.db), (st) => Effect.ignore(st.close))
        yield* Effect.forkScoped(encryptFilesLater(h.root, st))
        return yield* f
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )
  // The step itself runs on real files, which the clock doesn't wait for.
  // It is given the test's own time limit, however busy the computer is.
  const settled = (h: Home, want: number, meanwhile: Effect.Effect<void> = Effect.void) =>
    Effect.gen(function* () {
      while (filesAsText(h) !== want) {
        yield* meanwhile
        yield* Effect.promise(() => Bun.sleep(20))
      }
    })

  test("a gateway leaves the files for an older version for 10 minutes, however often it restarts", async () => {
    const h = older()
    const early = Effect.gen(function* () {
      yield* TestClock.adjust("4 minutes")
      yield* Effect.promise(() => Bun.sleep(200))
      return filesAsText(h)
    })
    expect(await gateway(h, early)).toBe(3)
    // Started again 8 minutes after the first start, with 2 to go.
    const first = new Date(Date.UTC(1970, 0, 1) - 8 * 60_000).toISOString()
    await h.store((st) => st.setSetting("secrets.first-start", first))
    await gateway(h, Effect.andThen(TestClock.adjust("3 minutes"), settled(h, 0)))
    expect(await used(h)).toEqual(SECRETS)
  }, 60_000)

  test("a gateway that couldn't encrypt the files tries again, and until then status says why it failed", async () => {
    const h = older()
    const said = async () => secretsNotices(await status(h)).join()
    fs.chmodSync(join(h.root, "credentials"), 0o500)
    const failed = Effect.promise(async () => {
      while (!(await said()).includes("couldn't")) await Bun.sleep(20)
      return said()
    })
    const first = await gateway(
      h,
      Effect.gen(function* () {
        yield* TestClock.adjust("11 minutes")
        const now = yield* failed
        // The other files didn't wait for the one that failed.
        expect(filesAsText(h)).toBe(1)
        fs.chmodSync(join(h.root, "credentials"), 0o700)
        yield* settled(h, 0, TestClock.adjust("61 minutes"))
        return now
      })
    )
    expect(first).toContain("Not encrypted yet: download credential (corp). The gateway couldn't: ")
    expect(first).toContain("auth-profiles.json")
    expect(first).toContain("tries again every hour")
    expect(first).not.toContain("10 minutes")
    expect(secretsNotices(await status(h))).toEqual([])
  }, 60_000)

  test("a root without secrets makes no key", async () => {
    const h = home()
    await h.store((st) => st.setSetting("a", "b"))
    expect([keyFiles(h), fs.existsSync(join(h.root, "encryption.json"))]).toEqual([[], false])
  })
})

const probe = (h: Home, at: number, stopAt = "") =>
  Bun.spawn(["bun", join(import.meta.dir, "probe.ts"), h.db, String(at), stopAt], {
    env: { PATH: process.env["PATH"] ?? "", ...h.env },
    stdout: "pipe",
    stderr: "pipe"
  })

test("a conversion stopped dead at any step loses nothing, and the next open finishes it", async () => {
  const steps = [
    "before the first secret",
    "before the last secret",
    "before the commit",
    "before the rewrite",
    "before the checkpoint",
    "before it is recorded"
  ]
  const stoppedAt = async (step: string) => {
    const h = older()
    const p = probe(h, 0, step)
    await p.exited
    expect([step, p.signalCode, await new Response(p.stdout).text()]).toEqual([step, "SIGKILL", ""])
    expect([step, await used(h)]).toEqual([step, SECRETS])
    expect([step, leaks(h.root).filter((l) => l.startsWith("local-base.db"))]).toEqual([step, []])
    expect((await status(h)).problem).toBe("")
  }
  await Promise.all(steps.map(stoppedAt))
}, 60_000)

test("a key that was made and not recorded before the power went is no obstacle", async () => {
  const h = older()
  const made = await h.run(Effect.flatMap(keyPlace, (place) => createKey(place, h.root)))
  fs.writeFileSync(join(h.keys, "0000000000000000.key.1.tmp"), "AAAA")
  expect(keyFiles(h)).toContain(`${made.id}.key`)
  expect(await used(h)).toEqual(SECRETS)
  expect((await status(h)).problem).toBe("")
})

test("processes that start at once share one key", async () => {
  for (const env of [{}, { LOCALBASE_SECRETS_KEY_FILE: join(tempDir(), "mounted.key") }]) {
    const h = older(env)
    const at = Date.now() + 1500
    const all = Array.from({ length: 6 }, () => probe(h, at))
    for (const p of all) {
      expect(await new Response(p.stdout).text()).toBe(`RESULT ${JSON.stringify([SECRETS.hf, SECRETS.otel])}\n`)
    }
    if (!("LOCALBASE_SECRETS_KEY_FILE" in env)) expect(keyFiles(h).length).toBe(1)
    expect(await used(h)).toEqual(SECRETS)
  }
}, 60_000)

test("a file that is made once keeps the first one's content", () => {
  const path = join(tempDir(), "once")
  expect([publishOnce(path, "first"), publishOnce(path, "second"), fs.readFileSync(path, "utf8")]).toEqual([
    true,
    false,
    "first"
  ])
  expect(fs.readdirSync(join(path, ".."))).toEqual(["once"])
})

describe("a secret opens only where it belongs", () => {
  test("not with another context, another key, or a changed byte", async () => {
    const [a, b] = await Promise.all([1, 2].map((n) => importKey(new Uint8Array(32).fill(n))))
    const sealed = await seal(a!, "s", ["config", "hf_token"])
    expect(await unseal(a!, sealed, ["config", "hf_token"])).toBe("s")
    expect(await unseal(a!, sealed, ["config", "otel_headers"])).toBeUndefined()
    expect(await unseal(b!, sealed.replace(a!.id, b!.id), ["config", "hf_token"])).toBeUndefined()
    const changed = sealed.slice(0, -4) + (sealed.at(-4) === "A" ? "B" : "A") + sealed.slice(-3)
    expect(await unseal(a!, changed, ["config", "hf_token"])).toBeUndefined()
    expect(await seal(a!, "s", ["config", "hf_token"])).not.toBe(sealed)
  })

  test("one swapped in the database isn't used, is named, and stays through a save", async () => {
    const h = await converted()
    await h.store((st) => st.sql`UPDATE config SET hf_token = (SELECT secret FROM tool_servers)`)
    const token = await h.store((st) =>
      Effect.gen(function* () {
        const config = yield* st.loadConfig()
        yield* st.saveConfig({ ...config, ctxSize: 8192 })
        return (yield* st.loadConfig()).hfToken
      })
    )
    expect(isSealed(token)).toBe(true)
    expect((await status(h)).unreadable).toMatchObject([
      { name: "Hugging Face token", why: expect.stringContaining("moved") }
    ])
    expect(await used(h)).toMatchObject({ otel: SECRETS.otel, tool: SECRETS.tool })
  })
})

test("a tool server's secret goes with its site: not to another, and still after an edit", async () => {
  const h = await converted()
  const server = () => h.store((st) => Tools.toolServers(st, "me", TOOL_ID)).then((all) => all[0]!)
  const edit = async (address: string, secret: string) => {
    const was = await server()
    await h.store((st) => Tools.editToolServer(st, "me", TOOL_ID, { ...was, address, secret }, undefined))
    return (await server()).secret
  }
  expect(await edit("https://notes.example/other?x=1", SECRETS.tool)).toBe(SECRETS.tool)
  expect(await edit("https://elsewhere.example/mcp", "typed again")).toBe("typed again")
  expect(await edit("https://notes.example/mcp", "typed again")).toBe("typed again")
  for (const address of ["https://evil.example/mcp", "http://notes.example/mcp", "https://notes.example:8443/mcp"]) {
    await h.store((st) => st.sql`UPDATE tool_servers SET address = ${address}`)
    expect(isSealed((await server()).secret)).toBe(true)
  }
  expect((await status(h)).unreadable).toMatchObject([{ why: expect.stringContaining("moved") }])
})

test("while an older gateway runs nothing is encrypted, since it couldn't read it", async () => {
  const h = older()
  const gateway = Bun.spawn(["bun", "-e", "await Bun.sleep(1e6)", "serve"])
  afterTest(() => gateway.kill())
  const lock = join(h.root, "runtime", "gateway.lock")
  fs.mkdirSync(lock, { recursive: true, mode: 0o700 })
  const root = fs.realpathSync(h.root)
  const owner = {
    version: 2,
    instanceId: "i",
    root,
    rootHash: "h",
    pid: gateway.pid,
    startedAt: "",
    host: "",
    port: 1,
    instanceToken: "t"
  }
  const runs = (more: object) =>
    fs.writeFileSync(join(lock, "owner.json"), JSON.stringify({ ...owner, ...more }), { mode: 0o600 })
  runs({})
  expect(await used(h)).toEqual(SECRETS)
  expect(leaks(h.root).filter((l) => l.startsWith("local-base.db:")).length).toBe(3)
  const s = await status(h)
  expect(s.problem).toContain(`(process ${gateway.pid}) is an older version`)
  expect(s.problem).toContain("local-base restart")
  expect(s.asText).toEqual(allNames)
  expect(keyFiles(h)).toEqual([])
  const refused = await h.store((st) =>
    Effect.flatMap(st.loadConfig(), (c) => Effect.flip(st.saveConfig({ ...c, hfToken: "hf_NEW" })))
  )
  expect(refused).toMatchObject({ _tag: "SecretKeyError" })
  runs({ secrets: 1 })
  expect(await used(h)).toEqual(SECRETS)
  expect(leaks(h.root).filter((l) => l.startsWith("local-base.db"))).toEqual([])
})

test("another program with the process id of an older gateway that died doesn't stand in the way", async () => {
  const h = older()
  const lock = join(h.root, "runtime", "gateway.lock")
  fs.mkdirSync(lock, { recursive: true, mode: 0o700 })
  const root = fs.realpathSync(h.root)
  const rest = { instanceId: "i", rootHash: "h", startedAt: "", host: "", port: 1, instanceToken: "t" }
  // This process, which is a test run and no gateway.
  const owner = { version: 2, root, pid: process.pid, ...rest }
  fs.writeFileSync(join(lock, "owner.json"), JSON.stringify(owner), { mode: 0o600 })
  expect(await used(h)).toEqual(SECRETS)
  expect(leaks(h.root).filter((l) => l.startsWith("local-base.db"))).toEqual([])
  expect((await status(h)).problem).toBe("")
})

describe("without its key", () => {
  const save = (h: Home, hfToken: string) =>
    h.store((st) => Effect.flatMap(st.loadConfig(), (c) => Effect.result(st.saveConfig({ ...c, hfToken }))))

  const broken: Record<string, (path: string) => void> = {
    gone: (path) => fs.rmSync(path),
    "another in its place": (path) => fs.writeFileSync(path, Buffer.alloc(32, 7).toString("base64")),
    empty: (path) => (fs.writeFileSync(path, ""), fs.utimesSync(path, 1, 1)),
    "readable by others": (path) => fs.chmodSync(path, 0o644),
    unreadable: (path) => fs.chmodSync(path, 0o000),
    "a link": (path) => (fs.renameSync(path, path + ".real"), fs.symlinkSync(path + ".real", path))
  }
  test.each(Object.keys(broken))("%s: the root opens, names what is lost, and makes no other key", async (how) => {
    const h = await converted()
    const [file] = keyFiles(h)
    const path = join(h.keys, file!)
    const key = fs.readFileSync(path)
    broken[how]!(path)
    const files = keyFiles(h)
    const s = await status(h)
    expect(s.unreadable.map((u) => u.name)).toEqual(allNames)
    expect(s.unreadable[0]!.restore).toBe(`local-base --root ${fs.realpathSync(h.root)} configure --hf-token <token>`)
    expect(s.problem).toContain(path)
    expect(JSON.stringify(s)).not.toContain(key.toString().trim())
    const refused = await save(h, "hf_ANOTHER")
    expect(refused).toMatchObject({ _tag: "Failure", failure: { _tag: "SecretKeyError", message: s.problem } })
    // What needs no secret goes on as before, and saving loses nothing.
    await h.store((st) => Effect.flatMap(st.loadConfig(), (c) => st.saveConfig({ ...c, ctxSize: 8192 })))
    expect(keyFiles(h)).toEqual(files)
    fs.rmSync(path, { force: true })
    fs.writeFileSync(path, key, { mode: 0o600 })
    expect(await used(h)).toEqual(SECRETS)
    expect((await h.store((st) => st.loadConfig())).ctxSize).toBe(8192)
  })

  test("forgetting what can't be read clears it, and only then is there a new key", async () => {
    const h = await converted()
    const [file] = keyFiles(h)
    fs.renameSync(join(h.keys, file!), join(h.root, "..", "aside"))
    await h.store((st) => forgetLost(h.root, st))
    expect(await status(h)).toMatchObject({ problem: "", unreadable: [], asText: [], encrypted: 0 })
    expect(keyFiles(h)).toEqual([])
    // The provider without a secret stays.
    expect((await h.run(loadAccess(h.root)))!.provider.registrations.map((r) => r.id)).toEqual(["public"])
    expect(await h.run(loadEmail(h.root))).toBeUndefined()
    expect((await save(h, "hf_ANOTHER"))._tag).toBe("Success")
    expect((await h.store((st) => st.loadConfig())).hfToken).toBe("hf_ANOTHER")
    expect(keyFiles(h).length).toBe(1)
    expect(keyFiles(h)).not.toContain(file!)
  })

  test.each(["readable by others", "unreadable", "a link"])("%s: forgetting changes nothing", async (how) => {
    const h = await converted()
    const path = join(h.keys, keyFiles(h)[0]!)
    const key = fs.readFileSync(path)
    broken[how]!(path)
    let recorded = 0
    const said = await h.store((st) =>
      Effect.flip(
        forgetLost(
          h.root,
          st,
          Effect.sync(() => recorded++)
        )
      )
    )
    expect(said).toMatchObject({ message: expect.stringContaining("Nothing was deleted.") })
    expect(recorded).toBe(0)
    fs.rmSync(path)
    fs.writeFileSync(path, key, { mode: 0o600 })
    expect(await used(h)).toEqual(SECRETS)
  })

  test("another HOME: it says where the key is, and neither forgets nor makes another", async () => {
    const h = await converted()
    const path = join(h.keys, keyFiles(h)[0]!)
    const other = tempDir()
    const away = { ...h, ...home({}, other), root: h.root, db: h.db }
    const elsewhere: Home = {
      ...away,
      store: (f) => away.run(Effect.acquireUseRelease(Store.open(h.db), f, (st) => Effect.ignore(st.close)))
    }
    expect((await status(elsewhere)).problem).toContain(`is at ${path}, but this command looks for it at ${other}`)
    const forgot = await elsewhere.store((st) => Effect.flip(forgetLost(h.root, st)))
    expect(forgot).toMatchObject({ message: expect.stringContaining("the same HOME") })
    expect((await save(elsewhere, "hf_ANOTHER"))._tag).toBe("Failure")
    expect(fs.existsSync(join(other, "Library"))).toBe(false)
    expect(await used(h)).toEqual(SECRETS)
    // The note is only shown: it leads to no key, even a right one.
    expect((await elsewhere.store((st) => st.loadConfig())).hfToken).toStartWith("localbase-sealed:")
  })

  test.each(["database", "files"])("no new key over what another encrypted in the %s, record or not", async (where) => {
    const h = await converted()
    if (where === "files") await h.store((st) => st.sql`UPDATE config SET hf_token = '', otel_headers = ''`)
    if (where === "files") await h.store((st) => st.sql`DELETE FROM tool_servers`)
    else
      for (const f of ["ui-access.json", "email-delivery.json", "credentials"])
        fs.rmSync(join(h.root, f), { recursive: true })
    const path = join(h.keys, keyFiles(h)[0]!)
    fs.renameSync(path, join(h.root, "..", "aside"))
    fs.rmSync(join(h.root, "encryption.json"))
    expect(await save(h, "hf_ANOTHER")).toMatchObject({ _tag: "Failure", failure: { _tag: "SecretKeyError" } })
    const profile = { id: "new", origins: ["https://n.example"], headers: { "X-T": "NEW_HEADER" } }
    expect(await h.run(Effect.flip(saveProfile(h.root, profile)))).toMatchObject({ _tag: "SecretKeyError" })
    expect((await status(h)).problem).toContain("is missing")
    expect([keyFiles(h), fs.existsSync(join(h.root, "encryption.json"))]).toEqual([[], false])
    fs.renameSync(join(h.root, "..", "aside"), path)
    expect((await save(h, "hf_ANOTHER"))._tag).toBe("Success")
    expect(keyFiles(h).length).toBe(1)
  })

  test("a database put back from before the conversion is converted with the key there is", async () => {
    const h = await converted()
    const files = keyFiles(h)
    for (const suffix of ["", "-wal", "-shm", "-wal-owner"]) fs.rmSync(h.db + suffix, { force: true })
    plantDatabase(h)
    plantFiles(h.root)
    expect(await used(h)).toEqual(SECRETS)
    expect(keyFiles(h)).toEqual(files)
  })

  test("a root that moved, or lost its record, finds its key by what is encrypted", async () => {
    const h = await converted()
    const files = keyFiles(h)
    fs.rmSync(join(h.root, "encryption.json"))
    expect(await used(h)).toEqual(SECRETS)
    const moved = join(h.root, "..", "moved")
    fs.renameSync(h.root, moved)
    const token = await h.run(
      Effect.acquireUseRelease(
        Store.open(join(moved, "local-base.db")),
        (st) => st.loadConfig(),
        (st) => Effect.ignore(st.close)
      )
    )
    expect(token.hfToken).toBe(SECRETS.hf)
    expect(keyFiles(h)).toEqual(files)
  })
})

describe("a link to a key that leads nowhere now", () => {
  const linked = async (what: "file" | "folder") => {
    const dir = tempDir()
    const disk = join(dir, "disk")
    fs.mkdirSync(disk)
    fs.writeFileSync(join(disk, "key"), Buffer.alloc(32, 9).toString("base64"), { mode: 0o600 })
    const link = join(dir, "link")
    fs.symlinkSync(what === "file" ? join(disk, "key") : disk, link)
    const h = await converted({ LOCALBASE_SECRETS_KEY_FILE: what === "file" ? link : join(link, "key") })
    return { h, link, away: () => fs.renameSync(disk, disk + "-away"), back: () => fs.renameSync(disk + "-away", disk) }
  }
  test.each(["file", "folder"] as const)("the %s: forgetting changes nothing, and it comes back", async (what) => {
    const { h, link, away, back } = await linked(what)
    away()
    const said = await h.store((st) => Effect.flip(forgetLost(h.root, st)))
    expect(said).toMatchObject({ message: expect.stringContaining(`${link} is a link to something that isn't there`) })
    expect((await status(h)).unreadable.map((u) => u.name)).toEqual(allNames)
    // Looked for elsewhere, the link where it was still counts.
    const elsewhere = { ...h, ...home({}, join(h.root, "..")) }
    const there = await elsewhere.store((st) => Effect.flip(forgetLost(h.root, st)))
    expect(there).toMatchObject({ message: expect.stringContaining("may still be at") })
    back()
    expect(await used(h)).toEqual(SECRETS)
  })

  test("once the link is gone too, the key is", async () => {
    const { h, link, away } = await linked("file")
    away()
    fs.rmSync(link)
    await h.store((st) => forgetLost(h.root, st))
    expect((await status(h)).encrypted).toBe(0)
  })
})

describe("with nothing encrypted, what became of the old key doesn't matter", () => {
  const save = (h: Home, hfToken: string) =>
    h.store((st) => Effect.flatMap(st.loadConfig(), (c) => st.saveConfig({ ...c, hfToken })))
  const emptied = async () => {
    const h = await converted()
    await h.store((st) => st.sql`UPDATE config SET hf_token = '', otel_headers = ''`)
    await h.store((st) => st.sql`DELETE FROM tool_servers`)
    for (const f of ["ui-access.json", "email-delivery.json", "credentials"])
      fs.rmSync(join(h.root, f), { recursive: true })
    return { h, old: join(h.keys, keyFiles(h)[0]!) }
  }
  const token = (h: Home) => h.store((st) => st.loadConfig()).then((c) => c.hfToken)

  test("another HOME makes its own, and the old one stays", async () => {
    const { h, old } = await emptied()
    const other = home({}, tempDir())
    const elsewhere: Home = {
      ...other,
      root: h.root,
      store: (f) => other.run(Effect.acquireUseRelease(Store.open(h.db), f, (st) => Effect.ignore(st.close)))
    }
    await save(elsewhere, "hf_NEW")
    expect(await token(elsewhere)).toBe("hf_NEW")
    expect([keyFiles(other).length, fs.existsSync(old)]).toEqual([1, true])
  })

  test("a mounted file that is chosen later is used", async () => {
    const { h, old } = await emptied()
    const file = join(tempDir(), "key")
    const mounted = { ...h, ...home({ LOCALBASE_SECRETS_KEY_FILE: file }, join(h.root, "..")) }
    await save(mounted, "hf_NEW")
    expect(await token(mounted)).toBe("hf_NEW")
    expect([fs.existsSync(file), keyFiles(h).length, fs.existsSync(old)]).toEqual([true, 1, true])
  })

  test("one that others can read is left for a new one, and a good one is kept", async () => {
    const { h, old } = await emptied()
    await save(h, "hf_NEW")
    expect(keyFiles(h).length).toBe(1)
    await save(h, "")
    fs.chmodSync(old, 0o644)
    await save(h, "hf_NEWER")
    expect(await token(h)).toBe("hf_NEWER")
    expect([keyFiles(h).length, fs.existsSync(old)]).toEqual([2, true])
  })

  const spoil: Record<string, (path: string) => void> = {
    "cut short": (path) => fs.truncateSync(path, fs.statSync(path).size - 5),
    "not readable": (path) => fs.chmodSync(path, 0o000)
  }
  test.each(Object.keys(spoil))(
    "but a settings file that is %s may hold some: no new key, and it is named",
    async (how) => {
      const { h, old } = await emptied()
      plantFiles(h.root)
      await h.run(encryptFiles(h.root))
      fs.rmSync(join(h.root, "ui-access.json"))
      fs.rmSync(join(h.root, "credentials"), { recursive: true })
      const file = join(h.root, "email-delivery.json")
      spoil[how]!(file)
      fs.renameSync(old, join(h.root, "..", "aside"))
      const refused = await h.store((st) =>
        Effect.flatMap(st.loadConfig(), (c) => Effect.flip(st.saveConfig({ ...c, hfToken: "hf_NEW" })))
      )
      expect(refused).toMatchObject({ _tag: "SecretKeyError", message: expect.stringContaining(file) })
      expect(keyFiles(h)).toEqual([])
      expect(secretsNotices(await status(h)).join()).toContain(file)
      // With the key there, it stands in nobody's way.
      fs.renameSync(join(h.root, "..", "aside"), old)
      await save(h, "hf_NEW")
      expect(await token(h)).toBe("hf_NEW")
    }
  )

  test("a broken settings file without an encrypted secret blocks nothing, and saving repairs any broken one", async () => {
    const { h, old } = await emptied()
    const file = join(h.root, "email-delivery.json")
    fs.rmSync(old)
    fs.writeFileSync(file, "{", { mode: 0o600 })
    await save(h, "hf_NEW")
    expect(await token(h)).toBe("hf_NEW")
    await save(h, "")
    fs.rmSync(join(h.keys, keyFiles(h)[0]!))
    plantFiles(h.root)
    const email = (await h.run(loadEmail(h.root)))!
    fs.writeFileSync(file, '{"password":"localbase-sealed:v1:0000000000000000:AAAA', { mode: 0o600 })
    for (const f of ["ui-access.json", "credentials"]) fs.rmSync(join(h.root, f), { recursive: true })
    await h.run(saveEmail(h.root, email))
    expect((await h.run(loadEmail(h.root)))?.authentication.password).toBe(SECRETS.smtp)
    expect(leaks(h.root)).toEqual([])
  })
})

test("a forget that is killed once anything is gone has recorded it", async () => {
  const h = await converted()
  fs.rmSync(join(h.keys, keyFiles(h)[0]!))
  // What another process sees at the moment of the record is what a kill then would leave.
  let left: unknown
  const record = Effect.sync(() => {
    const db = new Database(h.db, { readonly: true })
    left = [
      db.query("SELECT hf_token != '' AS kept FROM config").get(),
      fs.existsSync(join(h.root, "email-delivery.json"))
    ]
    db.close()
  })
  await h.store((st) => forgetLost(h.root, st, record))
  expect(left).toEqual([{ kept: 1 }, true])
  expect((await status(h)).encrypted).toBe(0)
})

test("tests keep keys in a home of the run's own, whatever a test sets", async () => {
  const { folder } = await Effect.runPromise(keyPlace)
  expect(fs.realpathSync(tmpdir())).toBe(folder.slice(0, fs.realpathSync(tmpdir()).length))
})

describe("where a key may be", () => {
  test("two roots of one user have a key each", async () => {
    const a = older()
    const dir = join(a.root, "..")
    const b = { ...home({}, dir), root: join(dir, "second"), db: join(dir, "second", "local-base.db") }
    fs.mkdirSync(b.root)
    plantDatabase(b)
    await a.store(() => Effect.void)
    await b.run(
      Effect.acquireUseRelease(
        Store.open(b.db),
        () => Effect.void,
        (st) => Effect.ignore(st.close)
      )
    )
    expect(keyFiles(a).length).toBe(2)
    expect((fs.statSync(join(a.keys, keyFiles(a)[0]!)).mode & 0o777).toString(8)).toBe("600")
    expect((fs.statSync(a.keys).mode & 0o777).toString(8)).toBe("700")
  })

  test("a mounted file may be a link that anyone reads, in hex or base64, and not one that anyone changes", async () => {
    const dir = tempDir()
    const file = join(dir, "key")
    fs.writeFileSync(join(dir, "real"), Buffer.alloc(32, 9).toString("hex") + "\n", { mode: 0o444 })
    fs.symlinkSync(join(dir, "real"), file)
    const h = await converted({ LOCALBASE_SECRETS_KEY_FILE: file })
    expect(await used(h)).toEqual(SECRETS)
    expect([leaks(h.root), keyFiles(h)]).toEqual([[], []])
    fs.chmodSync(join(dir, "real"), 0o666)
    expect((await status(h)).problem).toContain("Any user can change")
  })

  test("never in the data directory: secrets then stay as they were, and it says so", async () => {
    const h = older()
    const inside = { ...h, ...home({ LOCALBASE_SECRETS_KEY_FILE: join(h.root, "key") }, join(h.root, "..")) }
    expect(await used(inside)).toEqual(SECRETS)
    const s = await status(inside)
    expect(s.problem).toContain("inside the data directory")
    expect(s.asText).toEqual(allNames)
    // Nothing new is stored as text.
    const saved = await inside.store((st) =>
      Effect.flatMap(st.loadConfig(), (c) => Effect.result(st.saveConfig({ ...c, hfToken: "hf_NEW" })))
    )
    expect(saved._tag).toBe("Failure")
    expect(leaks(h.root).join()).not.toContain("hf_NEW")
  })

  test("not in a container's own layer when the data is outside it", () => {
    expect([
      losesKey(true, 1, 2, 1),
      losesKey(true, 1, 1, 1),
      losesKey(true, 2, 2, 1),
      losesKey(false, 1, 2, 1)
    ]).toEqual([true, false, false, false])
  })

  test("a key that isn't trusted once it is made doesn't stay behind", async () => {
    const h = home()
    plantDatabase(h)
    const real = process.getuid
    process.getuid = () => 1 + real!()
    try {
      for (let i = 0; i < 3; i++)
        await h.store((st) => Effect.sync(() => expect(st.unprotected).toContain("Another user owns")))
    } finally {
      process.getuid = real!
    }
    expect(keyFiles(h)).toEqual([])
    plantFiles(h.root)
    expect(await used(h)).toEqual(SECRETS)
  })

  test("a folder nobody may write to is said in the log and by status, and the root still opens", async () => {
    const h = older()
    const parent = join(h.root, "..", process.platform === "darwin" ? "Library" : ".local")
    fs.mkdirSync(parent, { mode: 0o500 })
    expect(await used(h)).toEqual(SECRETS)
    const lines: Array<string> = []
    const logger = Logger.make((o) => lines.push(String(o.message)))
    await h.store((st) => logSecrets(h.root, st).pipe(Effect.provide(Logger.layer([logger]))))
    const s = await status(h)
    for (const said of [lines.join(), secretsNotices(s).join()]) {
      expect(said).toContain("can't be made at")
      expect(said).toContain("still stored as text: Hugging Face token")
      expect(said).not.toContain("10 minutes")
    }
    fs.chmodSync(parent, 0o700)
    expect((await status(h)).problem).toBe("")
  })

  test("a place that can't be written says so, and the root still opens", async () => {
    const h = older()
    fs.writeFileSync(join(h.root, "..", process.platform === "darwin" ? "Library" : ".local"), "")
    expect(await used(h)).toEqual(SECRETS)
    const error = await h.run(Effect.flip(vaultOf(h.root).seal("x", ["config", "hf_token"])))
    expect(error.message).toContain("can't be made at")
  })
})
