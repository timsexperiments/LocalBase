// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A fake release for the upgrade tests: keys, tar.gz and zip archives, and a server for them. */
import { afterAll } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { ConfigProvider, Effect } from "effect"
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as zlib from "node:zlib"
import * as U from "../../src/upgrade/upgrade.ts"

const dirs: Array<string> = []
const servers: Array<{ stop: (force?: boolean) => unknown }> = []

afterAll(() => {
  for (const s of servers.splice(0)) s.stop(true)
  for (const d of dirs.splice(0)) {
    Bun.spawnSync(["chmod", "-R", "u+rwx", d])
    fs.rmSync(d, { recursive: true, force: true })
  }
})

/** A fresh directory, removed after the test file. */
export const tempDir = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-upgrade-")))
  dirs.push(d)
  return d
}

/** Runs an effect with Bun's services and an empty environment. */
export const run = <A, E>(e: Effect.Effect<A, E, BunServices.BunServices>): Promise<A> =>
  Effect.runPromise(
    e.pipe(Effect.provide(BunServices.layer), Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))))
  )

/** Runs an effect: its failure, or it throws when it succeeds. */
export const failure = async <A, E>(e: Effect.Effect<A, E, BunServices.BunServices>): Promise<E> => {
  const r = await run(Effect.result(e))
  if (r._tag === "Success") throw new Error("it succeeded")
  return r.failure
}

export interface KeyPair {
  readonly id: string
  readonly priv: KeyObject
  readonly listed: U.Key
  readonly sign: (b: Uint8Array) => string
}

export const newKey = (id: string): KeyPair => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12)
  return {
    id,
    priv: privateKey,
    listed: { id, public: Buffer.from(raw).toString("base64") },
    sign: (b) => `${id} ${sign(null, b, privateKey).toString("base64")}\n`
  }
}

/** A script standing in for local-base: it prints a version. */
export const fakeBinary = (version: string): Uint8Array =>
  new TextEncoder().encode(`#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\nexit 0\n`)

const enc = new TextEncoder()

/** One tar entry: a regular file by default. */
export interface TarEntry {
  readonly name: string
  readonly body?: Uint8Array
  /** '0' regular, '2' symlink */
  readonly type?: string
  readonly linkname?: string
  readonly mode?: number
}

const octal = (n: number, width: number) => n.toString(8).padStart(width - 1, "0") + "\0"

const tarHeader = (e: TarEntry, size: number): Uint8Array => {
  const h = new Uint8Array(512)
  const put = (s: string, off: number) => h.set(enc.encode(s), off)
  put(e.name, 0)
  put(octal(e.mode ?? 0o644, 8), 100)
  put(octal(0, 8), 108)
  put(octal(0, 8), 116)
  put(octal(size, 12), 124)
  put(octal(0, 12), 136)
  put("        ", 148)
  put(e.type ?? "0", 156)
  put(e.linkname ?? "", 157)
  put("ustar\0" + "00", 257)
  let sum = 0
  for (const c of h) sum += c
  put(octal(sum, 7) + " ", 148)
  return h
}

/** A .tar.gz of entries, LICENSE first, as the Go test writes one. */
export const targz = (...entries: ReadonlyArray<TarEntry>): Uint8Array => {
  const parts: Array<Uint8Array> = []
  for (const e of [{ name: "./LICENSE", body: enc.encode("x\n") }, ...entries]) {
    const body = e.type === "2" ? new Uint8Array(0) : (e.body ?? new Uint8Array(0))
    parts.push(tarHeader(e, body.length), body, new Uint8Array((512 - (body.length % 512)) % 512))
  }
  parts.push(new Uint8Array(1024))
  return new Uint8Array(zlib.gzipSync(Buffer.concat(parts)))
}

/**
 * A .zip holding one deflated entry, as Go's zip.Writer CreateHeader writes one. With descriptor, the
 * entry has flag bit 3 and a data descriptor (signed) after its data, holding descriptor's CRC.
 */
export const zipped = (name: string, body: Uint8Array, descriptor?: number): Uint8Array => {
  const data = zlib.deflateRawSync(body)
  const crc = zlib.crc32(body)
  const flags = descriptor === undefined ? 0 : 0x8
  const desc = Buffer.alloc(descriptor === undefined ? 0 : 16)
  if (descriptor !== undefined) {
    desc.writeUInt32LE(0x08074b50, 0)
    desc.writeUInt32LE(descriptor, 4)
    desc.writeUInt32LE(data.length, 8)
    desc.writeUInt32LE(body.length, 12)
  }
  const nb = enc.encode(name)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(flags, 6)
  local.writeUInt16LE(8, 8)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(body.length, 22)
  local.writeUInt16LE(nb.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(flags, 8)
  central.writeUInt16LE(8, 10)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(body.length, 24)
  central.writeUInt16LE(nb.length, 28)
  central.writeUInt32LE(0, 42)
  const dirOffset = local.length + nb.length + data.length + desc.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(central.length + nb.length, 12)
  eocd.writeUInt32LE(dirOffset, 16)
  return new Uint8Array(Buffer.concat([local, nb, data, desc, central, nb, eocd]))
}

export const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")

export const LINUX_BINARY = U.assetBinary("linux", "amd64")
export const LINUX_ARCHIVE = U.assetArchive("linux", "amd64")

/** What a release publishes, signed by key, for linux-x64. */
export const newRelease = (key: KeyPair, version: string): Map<string, Uint8Array> => {
  const archive = targz({ name: "./" + LINUX_BINARY, body: fakeBinary(version), mode: 0o755 })
  const checksums = enc.encode(`${sha256(archive)}  ${LINUX_ARCHIVE}\n`)
  return new Map([
    [LINUX_ARCHIVE, archive],
    ["checksums.txt", checksums],
    ["checksums.txt.sig", enc.encode(key.sign(checksums))]
  ])
}

/** Serves a release's files under /<tag>/ on a free loopback port; asked lists the paths requested. */
export const serve = (tag: string, files: ReadonlyMap<string, Uint8Array>) => {
  const asked: Array<string> = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const path = new URL(req.url).pathname
      asked.push(path)
      const b = files.get(path.slice(`/${tag}/`.length))
      return path.startsWith(`/${tag}/`) && b !== undefined
        ? new Response(b)
        : new Response("404 page not found\n", { status: 404 })
    }
  })
  servers.push(server)
  return { url: `http://127.0.0.1:${server.port}`, asked }
}

/** Any handler on a free loopback port. */
export const serveWith = (fetch: (req: Request) => Response | Promise<Response>) => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch })
  servers.push(server)
  return `http://127.0.0.1:${server.port}`
}
