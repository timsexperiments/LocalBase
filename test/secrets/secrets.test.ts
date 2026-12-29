// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Stored secrets are encrypted, on a new root and on one from before, whatever interrupts it. */
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import * as fs from "node:fs"
import { join } from "node:path"
import { loadProfiles, saveProfile } from "../../src/acquire/profiles.ts"
import { loadAccess, saveAccess } from "../../src/auth/access.ts"
import { loadEmail, saveEmail } from "../../src/auth/email.ts"
import { importKey, isSealed, seal, unseal } from "../../src/secrets/envelope.ts"
import { encryptFiles } from "../../src/secrets/files.ts"
import { createKey, keyPlace, losesKey, publishOnce } from "../../src/secrets/keyfile.ts"
import { encryptFilesLater, forgetUnreadable, secretsNotices, secretsStatus } from "../../src/secrets/status.ts"
import { vaultOf } from "../../src/secrets/vault.ts"
import * as Store from "../../src/store/store.ts"
import * as Tools from "../../src/store/tools.ts"
import { tempDir } from "../tempDirs.ts"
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
    expect(secretsNotices(await status(h)).join()).toContain("Not encrypted yet: OIDC client secret (idp)")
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
    reader.run("COMMIT")
    reader.close()
    expect((await h.store((st) => st.loadConfig())).hfToken).toBe(SECRETS.hf)
    expect(leaks(h.root).filter((l) => l.startsWith("local-base.db"))).toEqual([])
  }, 30_000)

  test("a gateway leaves the files as the version before wrote them until it has run for a while", async () => {
    const h = older()
    const before = await h.run(
      Effect.gen(function* () {
        const later = yield* Effect.forkChild(encryptFilesLater(h.root))
        yield* TestClock.adjust("9 minutes")
        const found = leaks(h.root).filter((l) => l.includes(".json"))
        yield* TestClock.adjust("2 minutes")
        yield* Fiber.join(later)
        return found
      }).pipe(Effect.provide(TestClock.layer()))
    )
    expect(before.length).toBe(3)
    expect(leaks(h.root).filter((l) => l.includes(".json"))).toEqual([])
  })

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
    expect(s.unreadable[0]!.restore).toBe("local-base configure --hf-token <token>")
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
    await h.store((st) => forgetUnreadable(h.root, st))
    expect(await status(h)).toEqual({ problem: "", unreadable: [], asText: [], encrypted: 0 })
    expect(keyFiles(h).length).toBe(1)
    expect(keyFiles(h)).not.toContain(file!)
    // The provider without a secret stays.
    expect((await h.run(loadAccess(h.root)))!.provider.registrations.map((r) => r.id)).toEqual(["public"])
    expect(await h.run(loadEmail(h.root))).toBeUndefined()
    expect((await save(h, "hf_ANOTHER"))._tag).toBe("Success")
    expect((await h.store((st) => st.loadConfig())).hfToken).toBe("hf_ANOTHER")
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

  test("a place that can't be written says so, and the root still opens", async () => {
    const h = older()
    fs.writeFileSync(join(h.root, "..", process.platform === "darwin" ? "Library" : ".local"), "")
    expect(await used(h)).toEqual(SECRETS)
    const error = await h.run(Effect.flip(vaultOf(h.root).seal("x", ["config", "hf_token"])))
    expect(error.message).toContain("can't be made at")
  })
})
