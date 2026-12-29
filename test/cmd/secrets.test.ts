// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Stored secrets as the commands show, back up and restore them. */
import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { type Cli, sandbox } from "./harness.ts"

const box = sandbox()
const HF = "hf_CMD_PLANTED_1"
const HEADER = "CMD_PLANTED_HEADER_2"

/** A root with an encrypted token and download header, and a key of its own. */
const withSecrets = async () => {
  const key = join(box.path("keys"), "key")
  box.env({ LOCALBASE_SECRETS_KEY_FILE: key, PLANTED: HEADER })
  fs.mkdirSync(join(key, ".."), { recursive: true })
  const cli = await box.root()
  await cli.ok("configure --hf-token", HF)
  await cli.ok("auth-profiles add --id corp --origin https://models.example --header-env X-Token=PLANTED")
  return { cli, key }
}

const loseKey = (key: string) => fs.writeFileSync(key, Buffer.alloc(32, 7).toString("base64"))

const holds = (dir: string, text: string): Array<string> =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && fs.readFileSync(join(e.parentPath, e.name)).includes(text))
    .map((e) => e.name)

const token = (cli: Cli) => cli.store((st) => st.loadConfig()).then((c) => c?.hfToken)

test("status and doctor say all is well, or which secrets to enter again and how", async () => {
  const { cli, key } = await withSecrets()
  expect(await cli.json("secrets status")).toEqual({
    encrypted: 2,
    asText: [],
    oldText: false,
    unreadFiles: [],
    problem: "",
    unreadable: []
  })
  expect((await cli.json("doctor")).storedSecrets).toMatchObject({ encrypted: 2, problem: "" })
  const raw = fs.readFileSync(key, "utf8").trim()
  loseKey(key)
  const status = await cli.ok("secrets status")
  expect(status).toContain("is not the key that this root's secrets were encrypted with")
  expect(status).toContain("Can't be decrypted, so not used: Hugging Face token.")
  expect(status).toContain("auth-profiles add")
  const doctor = await cli.ok("doctor")
  expect(doctor).toContain("Stored secrets:")
  for (const out of [status, doctor])
    for (const s of [raw, HF, HEADER, "localbase-sealed"]) expect(out).not.toContain(s)
})

test("without the right key other settings still save, a new secret is refused, and forget clears the way", async () => {
  const { cli, key } = await withSecrets()
  loseKey(key)
  await cli.ok("configure --ctx-size 8192")
  await cli.fails("is not the key", "configure --hf-token", "hf_NEW")
  await cli.fails("is not the key", "auth-profiles add --id two --origin https://b.example --header-env X=PLANTED")
  await cli.refused("Re-run with --yes", "secrets forget")
  expect(await cli.ok("secrets forget --yes")).toContain("is not the key")
  expect(cli.audit().at(-1)?.attributes).toMatchObject({ action: "forget", target_kind: "secrets" })
  expect(await token(cli)).toBe("")
  expect(await cli.json("auth-profiles list")).toMatchObject({ profiles: [] })
  await cli.ok("configure --hf-token", "hf_NEW")
  expect(await token(cli)).toBe("hf_NEW")
  expect(await cli.json("secrets status")).toMatchObject({ encrypted: 1, unreadable: [] })
})

test("HF_TOKEN that can't be encrypted doesn't stop a new root from being configured", async () => {
  const cli = box.noRoot()
  box.env({ HF_TOKEN: HF, LOCALBASE_SECRETS_KEY_FILE: join(cli.dir, "key") })
  expect(await cli.ok("configure --defaults --no-create-key")).toContain("HF_TOKEN was not saved.")
  expect(await token(cli)).toBe("")
  expect(holds(cli.dir, HF)).toEqual([])
})

test("a backup restored elsewhere brings the secrets back, under a key of that computer", async () => {
  const { cli, key } = await withSecrets()
  const file = join(box.path("out"), "..", "backup.tar.gz")
  await cli.ok("backup --unencrypted-secrets --output", file)
  const unpacked = Buffer.from(Bun.gunzipSync(fs.readFileSync(file))).toString("latin1")
  expect(unpacked).toContain(HF)
  for (const s of [
    fs.readFileSync(key, "utf8").trim(),
    JSON.parse(cli.file("encryption.json") ?? "").key,
    "localbase-sealed:"
  ])
    expect(unpacked).not.toContain(s)
  const other = `${key}-elsewhere`
  box.env({ LOCALBASE_SECRETS_KEY_FILE: other })
  const there = box.noRoot()
  await there.ok("restore --yes", file)
  expect(await token(there)).toBe(HF)
  expect(fs.readFileSync(other, "utf8")).not.toBe(fs.readFileSync(key, "utf8"))
  expect([...holds(there.dir, HF), ...holds(there.dir, HEADER)]).toEqual([])
  expect(await there.json("secrets status")).toMatchObject({ encrypted: 2, asText: [], unreadable: [] })
})

test("a backup leaves out what can't be read and says so, and restoring an older one heals the root", async () => {
  const { cli, key } = await withSecrets()
  const dir = join(box.path("out"), "..")
  await cli.ok("backup --unencrypted-secrets --output", join(dir, "good.tar.gz"))
  loseKey(key)
  expect(await cli.ok("backup --unencrypted-secrets --output", join(dir, "without.tar.gz"))).toContain(
    "Hugging Face token"
  )
  const there = box.noRoot()
  await there.ok("restore --yes", join(dir, "without.tar.gz"))
  expect(await token(there)).toBe("")
  await cli.ok("restore --yes --replace", join(dir, "good.tar.gz"))
  expect(await token(cli)).toBe(HF)
  expect(await cli.json("secrets status")).toMatchObject({ encrypted: 2, problem: "", unreadable: [] })
})

test("forget doesn't touch secrets whose key is there but not usable, and says what to fix", async () => {
  const { cli, key } = await withSecrets()
  const env = process.env["LOCALBASE_SECRETS_KEY_FILE"]
  fs.chmodSync(key, 0o666)
  await cli.fails("Nothing was deleted. Any user can change", "secrets forget --yes")
  fs.chmodSync(key, 0o600)
  // Another place to look, as another HOME gives.
  box.env({ LOCALBASE_SECRETS_KEY_FILE: `${key}-elsewhere` })
  await cli.fails(`Nothing was deleted. The key to this root's stored secrets is at ${key}`, "secrets forget --yes")
  box.env({ LOCALBASE_SECRETS_KEY_FILE: env! })
  expect(await token(cli)).toBe(HF)
  expect(cli.audit().filter((r) => r.attributes["action"] === "forget")).toEqual([])
  fs.rmSync(key)
  expect(await cli.ok("secrets forget --yes")).toContain(`it should be at ${key}`)
})

test("a mounted key whose link leads nowhere now is out of reach: forget deletes nothing", async () => {
  const { cli, key } = await withSecrets()
  fs.renameSync(key, `${key}.real`)
  fs.symlinkSync(`${key}.real`, key)
  expect(await token(cli)).toBe(HF)
  fs.renameSync(`${key}.real`, `${key}.away`)
  await cli.fails("Nothing was deleted. The key to stored secrets should be at", "secrets forget --yes")
  fs.renameSync(`${key}.away`, `${key}.real`)
  expect(await cli.json("secrets status")).toMatchObject({ encrypted: 2, problem: "", unreadable: [] })
})

test("after a reset, or a restore over the root, another place to look gets a key of its own", async () => {
  const { cli, key } = await withSecrets()
  const file = join(box.path("out"), "..", "again.tar.gz")
  await cli.ok("backup --unencrypted-secrets --output", file)
  box.env({ LOCALBASE_SECRETS_KEY_FILE: `${key}-2` })
  expect((await cli.run("restore --yes --replace", file)).stderr).not.toContain("not encrypted")
  expect(await token(cli)).toBe(HF)
  expect(await cli.json("secrets status")).toMatchObject({ encrypted: 2, asText: [], problem: "", unreadable: [] })
  await cli.ok("auth-profiles remove corp")
  await cli.ok("reset --yes")
  box.env({ LOCALBASE_SECRETS_KEY_FILE: `${key}-3` })
  await cli.ok("configure --hf-token", "hf_NEW")
  expect(await token(cli)).toBe("hf_NEW")
  expect(fs.existsSync(key)).toBe(true)
})

test("a forget that fails half way is in the audit log all the same", async () => {
  const { cli, key } = await withSecrets()
  loseKey(key)
  fs.chmodSync(join(cli.dir, "credentials"), 0o500)
  expect((await cli.run("secrets forget --yes")).code).toBe(1)
  fs.chmodSync(join(cli.dir, "credentials"), 0o700)
  expect(cli.audit().at(-1)?.attributes).toMatchObject({ action: "forget", target_kind: "secrets" })
  await cli.ok("secrets forget --yes")
})

test("a restore that can't encrypt says so and why", async () => {
  const { cli } = await withSecrets()
  const file = join(box.path("out"), "..", "b.tar.gz")
  await cli.ok("backup --unencrypted-secrets --output", file)
  const there = box.noRoot()
  box.env({ LOCALBASE_SECRETS_KEY_FILE: join(there.dir, "key") })
  const said = await there.run("restore --yes", file)
  expect([said.code, said.stderr]).toEqual([0, expect.stringContaining("stored as text, not encrypted. The key")])
  expect(said.stderr).toContain("inside the data directory")
  expect(await token(there)).toBe(HF)
})

test("uninstall leaves the key and says where it is", async () => {
  const { cli, key } = await withSecrets()
  expect((await cli.json("uninstall --yes")).keyLeftBehind).toBe(key)
  expect(fs.existsSync(key)).toBe(true)
})
