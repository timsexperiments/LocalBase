// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Backups encrypted with a password: what they hide, what opens them, and what a damaged one can't do. */
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { Effect, Redacted } from "effect"
import { createHash, scryptSync } from "node:crypto"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import * as backup from "../../src/backup/backup.ts"
import { COST, type PasswordSource } from "../../src/backup/encryption.ts"
import { abandoned, WORKING_NAME } from "../../src/backup/layout.ts"
import type { Root } from "../../src/root/root.ts"
import {
  ALL_SECRETS,
  cleanUpAfterAll,
  fail,
  goodBackup,
  leftovers,
  newRoot,
  NOW,
  ok,
  tempDir,
  text,
  tree
} from "./helpers.ts"
import { HEAVY_WORK_MS } from "../timeouts.ts"

setDefaultTimeout(HEAVY_WORK_MS)

cleanUpAfterAll()

const PASSWORD = "PLANTED pässword 1"
const CHEAP = { N: 1 << 10, r: 8, p: 1 }
const PART = (1 << 16) + 16

const encrypted = async (r: Root, password = PASSWORD, cost = CHEAP) =>
  ok(
    backup.create({
      root: r,
      output: join(tempDir(), "b" + backup.EXTENSION),
      password: Redacted.make(password),
      cost,
      now: NOW
    })
  )

let shared: Uint8Array | undefined
/** The bytes of one encrypted backup, more than one part long. */
const sample = async (): Promise<Uint8Array<ArrayBuffer>> => {
  if (shared === undefined) {
    const { r } = await newRoot()
    // It doesn't compress, so the file has several parts.
    const noise = crypto.getRandomValues(new Uint8Array(60_000))
    for (const n of [1, 2, 3])
      fs.writeFileSync(
        join(r.dir, "catalog.d", `noise-${n}.json`),
        JSON.stringify({
          ...JSON.parse(fs.readFileSync(join(r.dir, "catalog.d", "my-model.json"), "utf8")),
          modelId: `noise-${n}`,
          notes: Buffer.from(noise.map((b) => b ^ n)).toString("base64")
        }),
        { mode: 0o600 }
      )
    shared = fs.readFileSync((await encrypted(r)).output)
  }
  return new Uint8Array(shared)
}

const fileOf = (bytes: Uint8Array): string => {
  const path = join(tempDir(), "b" + backup.EXTENSION)
  fs.writeFileSync(path, bytes, { mode: 0o600 })
  return path
}

const says = (...answers: ReadonlyArray<string>): PasswordSource<never> => {
  const left = [...answers]
  return {
    ask: () => Effect.sync(() => Redacted.make(left.shift() ?? "")),
    tries: answers.length,
    expected: true
  }
}

const open = (file: string, passwords: PasswordSource<never> | undefined = says(PASSWORD), target?: string) =>
  backup.stage(file, target ?? join(tempDir(), "restored"), false, [], {}, passwords)

const headerLength = (b: Uint8Array): number => {
  let at = -1
  for (let line = 0; line < 3; line++) at = b.indexOf(0x0a, at + 1)
  return at + 1
}

/** The header with its JSON changed, and a checksum that fits. */
const withHeader = (b: Uint8Array, change: (h: { format: string; kdf: Record<string, unknown> }) => void) => {
  const [magic = "", json = ""] = Buffer.from(b.subarray(0, headerLength(b)))
    .toString()
    .split("\n")
  const h = JSON.parse(json)
  change(h)
  const lines = `${magic}\n${JSON.stringify(h)}\n`
  const sum = createHash("sha256").update(lines).digest("hex")
  return Buffer.concat([Buffer.from(`${lines}${sum}\n`), b.subarray(headerLength(b))])
}

describe("an encrypted backup", () => {
  test("shows nothing of what it holds, and brings all of it back", async () => {
    const { r } = await newRoot()
    const res = await encrypted(r)
    expect(res).toMatchObject({ encrypted: true, manifest: { secrets: "included" } })
    expect(res.warning).toMatch(/encrypted with your password.*Hugging Face token.*can't be recovered/s)
    const raw = fs.readFileSync(res.output)
    for (const s of [...ALL_SECRETS, PASSWORD, "manifest", "local-base.db", "localbase.backup/"])
      expect(raw.includes(s)).toBe(false)
    expect(raw.indexOf(Buffer.from([0x1f, 0x8b, 8]))).not.toBe(headerLength(raw))
    expect(fs.statSync(res.output).mode & 0o777).toBe(0o600)

    const s = await ok(open(res.output))
    expect(s.report).toMatchObject({ encrypted: true, secretsUnlisted: [], putBack: [] })
    expect(s.report.secrets).toHaveLength(ALL_SECRETS.length)
    await ok(s.commit())
    const again = await ok(backup.stage(await goodBackup(), join(tempDir(), "plain"), false))
    expect(s.report.secrets).toEqual(again.report.secrets)
    again.discard()
  })

  test("can be opened by anything that knows the format", async () => {
    const b = await sample()
    const n = headerLength(b)
    const { kdf } = JSON.parse(Buffer.from(b.subarray(0, n)).toString().split("\n")[1] ?? "")
    expect(kdf).toMatchObject({ name: "scrypt", ...CHEAP })
    const raw = scryptSync(PASSWORD.normalize("NFC"), Buffer.from(kdf.salt, "base64"), 48, CHEAP).subarray(0, 32)
    const key = await crypto.subtle.importKey("raw", new Uint8Array(raw), "AES-GCM", false, ["decrypt"])
    const parts = Math.ceil((b.length - n) / PART)
    expect(parts).toBeGreaterThan(2)
    const plain: Array<Uint8Array> = []
    for (let i = 0; i < parts; i++) {
      const iv = new Uint8Array(12)
      new DataView(iv.buffer).setUint32(7, i)
      iv[11] = i === parts - 1 ? 1 : 0
      const sealed = b.slice(n + i * PART, n + (i + 1) * PART)
      const o = { name: "AES-GCM", iv, additionalData: b.slice(0, n) }
      plain.push(new Uint8Array(await crypto.subtle.decrypt(o, key, sealed)))
    }
    expect(Buffer.from(Bun.gunzipSync(Buffer.concat(plain))).includes("localbase.backup/v2")).toBe(true)
  })

  test("costs at least 128 MiB to try a password on", () => {
    expect(128 * COST.N * COST.r).toBeGreaterThanOrEqual(128 << 20)
  })

  test.each([COST, { N: 1 << 11, r: 8, p: 2 }])(
    "costs what is written in it, so a later version can raise it: %j",
    async (cost) => {
      const { r } = await newRoot()
      const s = await ok(open((await encrypted(r, PASSWORD, cost)).output))
      s.discard()
    }
  )

  test("two of the same root share nothing", async () => {
    const { r } = await newRoot()
    const [a, b] = [fs.readFileSync((await encrypted(r)).output), fs.readFileSync((await encrypted(r)).output)]
    expect(
      a.subarray(headerLength(a), headerLength(a) + 64).equals(b.subarray(headerLength(b), headerLength(b) + 64))
    ).toBe(false)
  })

  test("opens however a keyboard writes an accented letter", async () => {
    const file = fileOf(await sample())
    for (const form of ["NFC", "NFD"]) (await ok(open(file, says(PASSWORD.normalize(form))))).discard()
  })
})

describe("restoring refuses", () => {
  test("a wrong password, and says it isn't damage; a second answer can be right", async () => {
    const file = fileOf(await sample())
    const why = text(await fail(open(file, says("PLANTED wrong"))))
    expect(why).toContain("isn't the password")
    expect(why).not.toContain("damaged")
    ;(await ok(open(file, says("PLANTED wrong", PASSWORD)))).discard()
    expect(text(await fail(backup.stage(file, join(tempDir(), "r"), false)))).toContain("--password-file")
  })

  test("an unencrypted backup in an encrypted one's place", async () => {
    expect(text(await fail(open(await goodBackup())))).toContain("isn't encrypted, although you gave a password")
  })

  // The target's parent can't be written, so a restore that wrote anything first would fail for that instead.
  test("any damage as damage, before anything is written", async () => {
    const good = await sample()
    const n = headerLength(good)
    const parent = tempDir()
    const refusal = async (bytes: Uint8Array) => {
      fs.chmodSync(parent, 0o500)
      try {
        return text(await fail(open(fileOf(bytes), says(PASSWORD), join(parent, "restored"))))
      } finally {
        fs.chmodSync(parent, 0o700)
      }
    }
    const flipped = (at: number) => {
      const b = good.slice()
      b[at] = (b[at] ?? 0) ^ 1
      return b
    }
    // A damaged first line is no longer a backup's.
    for (let at = 0; at < n; at += at < 27 ? 13 : 7)
      expect([at, await refusal(flipped(at))]).toEqual([
        at,
        expect.stringMatching(at < 27 ? /password|not a LocalBase/ : /The backup is damaged: its first lines/)
      ])
    const damaged = expect.stringContaining("The backup is damaged: the password is right")
    for (const at of [n, n + 100, n + PART - 1, n + PART, n + 2 * PART + 5, good.length - 17, good.length - 1])
      expect([at, await refusal(flipped(at))]).toEqual([at, damaged])
    const part = (i: number) => good.subarray(n + i * PART, n + (i + 1) * PART)
    const last = Math.ceil((good.length - n) / PART) - 1
    const head = good.subarray(0, n)
    const middle = good.subarray(n, n + last * PART)
    for (const [name, bytes] of Object.entries({
      "nothing after the header": head,
      "cut in a part": good.subarray(0, good.length - 5),
      "cut at a part's end": Buffer.concat([head, middle]),
      "cut just after a part's end": Buffer.concat([head, middle, part(last).subarray(0, 5)]),
      "cut to an empty last part": Buffer.concat([head, middle, part(last).subarray(0, 16)]),
      "parts changed places": Buffer.concat([head, part(1), part(0), good.subarray(n + 2 * PART)]),
      "a part twice": Buffer.concat([head, part(0), good.subarray(n)]),
      "something added": Buffer.concat([good, Buffer.from("x")]),
      "a part's length added": Buffer.concat([good, part(0)])
    }))
      expect([name, await refusal(bytes)]).toEqual([name, damaged])
    expect(fs.readdirSync(parent)).toEqual([])
  })

  test("a header a file has no business with", async () => {
    const good = await sample()
    const refusal = async (change: Parameters<typeof withHeader>[1]) =>
      text(await fail(open(fileOf(withHeader(good, change)))))
    expect(await refusal((h) => void (h.format = "localbase.encrypted-backup/v9"))).toContain("Upgrade LocalBase")
    expect(await refusal((h) => void (h.kdf["N"] = 2 ** 30))).toContain("more memory or time")
    expect(await refusal((h) => void (h.kdf["p"] = 5))).toContain("more memory or time")
    expect(await refusal((h) => void Object.assign(h.kdf, { N: 2, r: 2 ** 22 }))).toContain("more memory or time")
    for (const [key, value] of Object.entries({ N: 1000, r: 0, p: -1, name: "none" }))
      expect(await refusal((h) => void (h.kdf[key] = value))).toContain("The backup is damaged")
    // Changed on purpose, with a checksum that fits: another key, so it can't be told from a wrong password.
    expect(await refusal((h) => void (h.kdf["N"] = 2048))).toContain("isn't the password")
  })
})

test("a backup killed at any moment leaves a whole file or none, and no secret where it was to go", async () => {
  const { r } = await newRoot()
  const out = tempDir()
  const names = new Set<string>()
  for (let n = 0; n < 24; n++) {
    const file = join(out, `b${n}${backup.EXTENSION}`)
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "process.ts"), "encrypted-backup", r.dir, file, PASSWORD],
      { stdout: "pipe", stderr: "inherit" }
    )
    // Killed from its first step on, however slow the computer.
    const reader = child.stdout.getReader()
    await reader.read()
    if (n % 6 === 5) await child.exited
    else await Bun.sleep((n * 9) % 160)
    child.kill("SIGKILL")
    await child.exited
    for (const e of fs.readdirSync(out, { recursive: true, withFileTypes: true })) {
      if (!e.isFile()) continue
      const body = fs.readFileSync(join(e.parentPath, e.name))
      for (const s of ALL_SECRETS) expect(body.includes(s)).toBe(false)
      expect(body.includes("manifest.json")).toBe(false)
    }
    if (fs.existsSync(file)) {
      names.add(file)
      ;(await ok(open(file))).discard()
    }
  }
  expect(names.size).toBeGreaterThan(0)
  // The next one removes what the killed ones left, and leaves nothing itself.
  await ok(backup.create({ root: r, output: join(out, "last" + backup.EXTENSION), password: Redacted.make(PASSWORD) }))
  expect([leftovers(out), abandoned(r.dir), leftovers(dirname(r.dir))]).toEqual([[], [], []])
}, 120_000)

test("a backup killed just after it got its name restores, and any other second name is still refused", async () => {
  const { r } = await newRoot()
  const { output } = await encrypted(r)
  const GONE = 2_147_483_000 // no process has this id
  const second = (name: string, of = output) => {
    const dir = join(dirname(output), name)
    fs.mkdirSync(dir, { mode: 0o700 })
    fs.linkSync(of, join(dir, WORKING_NAME))
    return dir
  }

  // Another killed run's file isn't touched.
  const mine = fileOf(new Uint8Array([1]))
  const other = second(`.local-base-temporary-backup-${GONE}-1`, mine)
  for (const name of ["copies", `.local-base-temporary-backup-${process.pid}-1`]) {
    const dir = second(name)
    expect(text(await fail(open(output)))).toContain("another hard link")
    expect(fs.readdirSync(dir)).toEqual([WORKING_NAME])
    fs.rmSync(dir, { recursive: true })
  }

  const killed = second(`.local-base-temporary-backup-${GONE}-2`)
  ;(await ok(open(output))).discard()
  expect([fs.readdirSync(killed), fs.readdirSync(other)]).toEqual([[], [WORKING_NAME]])
})

test("where the root's folder can't be written, the working files go beside the backup, and it says so", async () => {
  const parent = tempDir()
  const { r } = await newRoot(parent)
  const before = tree(parent, "root")
  fs.chmodSync(parent, 0o500)
  try {
    const res = await encrypted(r)
    expect(res.cautions.join(" ")).toContain("aren't encrypted")
    expect(fs.readdirSync(dirname(res.output))).toHaveLength(1)
  } finally {
    fs.chmodSync(parent, 0o700)
  }
  expect(tree(parent, "root")).toBe(before)
})
