// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Finding, verifying and installing a release of this binary. The check sends nothing about this
 * computer. A release is only installed if a compiled-in key signed its checksums, and nothing is
 * written over the running binary: it is replaced by a rename, and the old file is kept for rollback.
 */
import releaseKeys from "../../assets/release-keys.json" with { type: "json" }
import { Data, Duration, Effect, Exit, Option, Stream, Schema, Result } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { createHash, createPublicKey, verify } from "node:crypto"
import { environment, valueOf } from "../conf/environment.ts"
import { replaceWindows } from "../windows/replace.ts"
import * as fs from "node:fs"
import { join } from "node:path"
import { idleFetch, timeout as idleTimeout } from "../idle/idle.ts"
import { makeAgents, nodeRequest } from "../localhttp/nodeFetch.ts"
import { isLoopback, parseAddr } from "../netguard/addr.ts"
import { proxyFor, UrlError } from "../netguard/netguard.ts"
import { quoted } from "../termsafe/termsafe.ts"
import { ArchiveError, extractTarGz, extractZip } from "./archive.ts"
import { extraKeys } from "./testkey.ts"
import { presence } from "../lease/lease.ts"
import { readBounded } from "../shared/body.ts"
import { errorText } from "../shared/errors.ts"
import { rfc3339Local } from "../shared/time.ts"
import { jsonReader, text } from "../shared/schema.ts"

/** The one request the check makes. */
export const DEFAULT_API = "https://api.github.com/repos/timsexperiments/LocalBase/releases/latest"
/** Where a release's files are, under the tag. */
export const DEFAULT_FILES = "https://github.com/timsexperiments/LocalBase/releases/download"

/** Names the kept binary, beside the installed one. */
export const PREVIOUS_SUFFIX = process.platform === "win32" ? ".previous.exe" : ".previous"

const MAX_CHECKSUM_BYTES = 64 << 10
const MAX_SIGNATURE_BYTES = 8 << 10
const MAX_ARCHIVE_BYTES = 512 << 20
const CHECK_TIMEOUT = Duration.seconds(10)
/** What is taken out of an archive at most. PrepareOptions.maxBinary stands in for it in tests. */
export const MAX_BINARY_BYTES = 512 << 20

// ---- errors -------------------------------------------------------------------------------------

/** Why an upgrade step refused or failed. */
export class UpgradeError extends Data.TaggedError("UpgradeError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

/** This build cannot verify a release, so it will not install one. */
export class GateError extends Data.TaggedError("GateError")<{}> {
  override get message() {
    if (process.platform === "win32")
      return "signature verification required: this build has no release signing key. Use upgrade --check, then verify and extract the Windows ZIP manually."
    return "signature verification required: this build has no release signing key, so it cannot verify a release and will not install one. `local-base upgrade --check` still works. To update, install a verified release."
  }
}

const fail = (message: string, cause?: unknown) =>
  new UpgradeError(cause === undefined ? { message } : { message, cause })

// ---- the keys -----------------------------------------------------------------------------------

/**
 * A public key that can vouch for a release. A revoked key stays listed, so it is plain that it no
 * longer counts.
 */
export interface Key {
  readonly id: string
  /** base64 Ed25519 */
  readonly public: string
  readonly revoked?: boolean
}

/** Embedded at build time. */
export const RELEASE_KEYS: ReadonlyArray<Key> = releaseKeys

/** What this build accepts: RELEASE_KEYS and, only in a build defined with a test key, that key. */
export const trustedKeys = (): Array<Key> => [...RELEASE_KEYS, ...extraKeys()]

/** Whether any listed key can verify a release. */
export const ready = (keys: ReadonlyArray<Key>): boolean => keys.some((k) => k.revoked !== true)

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** Strict padded base64: the bytes, or undefined. */
export const decodeBase64 = (s: string): Uint8Array | undefined =>
  BASE64.test(s) ? new Uint8Array(Buffer.from(s, "base64")) : undefined

/** The words of a line. */
export const fields = (s: string): Array<string> => s.split(/\s+/).filter((f) => f !== "")

const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex")

const ed25519Verify = (pub: Uint8Array, body: Uint8Array, sig: Uint8Array): boolean => {
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, pub]), format: "der", type: "spki" })
    return verify(null, body, key, sig)
  } catch {
    return false
  }
}

const utf8 = new TextDecoder()

/**
 * Checks a signature file over body. It has one "<key id> <base64>" line per signing key, and any
 * listed, non-revoked key is enough. The key that verified, or an error.
 */
export const verifySignature = (body: Uint8Array, sig: Uint8Array, keys: ReadonlyArray<Key>): string | UpgradeError => {
  for (const line of utf8.decode(sig).split("\n")) {
    const f = fields(line)
    if (f.length !== 2) continue
    const raw = decodeBase64(f[1] ?? "")
    if (raw === undefined || raw.length !== 64) continue
    for (const k of keys) {
      if (k.id !== f[0] || k.revoked === true) continue
      const pub = decodeBase64(k.public)
      if (pub === undefined || pub.length !== 32) continue
      if (ed25519Verify(pub, body, raw)) return k.id
    }
  }
  return fail("the release's signature did not verify against any trusted key")
}

const HEX_HASH = /^[0-9a-f]{64}$/

/** One file's hash from a checksums.txt that has already been verified. */
export const findChecksum = (checksums: Uint8Array, name: string): string | UpgradeError => {
  for (const line of utf8.decode(checksums).split("\n")) {
    const f = fields(line)
    if (f.length === 2 && (f[1] ?? "").replace(/^\*/, "") === name && HEX_HASH.test(f[0] ?? "")) return f[0] ?? ""
  }
  return fail(`checksums.txt has no checksum for ${name}`)
}

// ---- the assets ---------------------------------------------------------------------------------

const assetTarget = (goos: string, goarch: string): string => {
  const os = goos === "darwin" ? "macos" : goos === "linux" ? "linux" : ""
  const arch = goarch === "arm64" ? "arm64" : goarch === "amd64" ? "x64" : ""
  return os === "" || arch === "" ? "" : `${os}-${arch}`
}

/** The binary's name inside a release archive, or "" if there is no such target. */
export const assetBinary = (goos: string, goarch: string): string => {
  if (goos === "win32" && goarch === "amd64") return "local-base.exe"
  const t = assetTarget(goos, goarch)
  return t === "" ? "" : "local-base-" + t
}

export const assetArchive = (goos: string, goarch: string): string => {
  if (goos === "win32" && goarch === "amd64") return "local-base-windows-x64.zip"
  const binary = assetBinary(goos, goarch)
  return binary === "" ? "" : binary + (goos === "darwin" ? ".zip" : ".tar.gz")
}

/** This process's platform and architecture, as release assets name them. */
export const thisPlatform = (): { readonly goos: string; readonly goarch: string } => ({
  goos: process.platform,
  goarch: process.arch === "x64" ? "amd64" : process.arch
})

// ---- reaching a release -------------------------------------------------------------------------

export type Fetch = (
  url: string,
  init: { readonly headers: Headers; readonly signal: AbortSignal }
) => Promise<Response>

/**
 * Where releases are. The defaults are GitHub's; the installer's LOCALBASE_RELEASE_URL also works,
 * for tests and mirrors, and signatures still apply. fetch defaults to {@link makeFetch}.
 */
export interface Source {
  readonly api: string
  readonly files: string
  readonly fetch?: Fetch
}

/** The default source with the environment's overrides. */
export const defaultSource = Effect.gen(function* () {
  const files = yield* valueOf(environment.releaseUrl)
  const api = yield* valueOf(environment.releaseApiUrl)
  return {
    api: api !== "" ? api : DEFAULT_API,
    files: files !== "" ? files.replace(/\/$/, "") : DEFAULT_FILES
  } satisfies Source
})

/** The characters a URL may have before the '@'. */
const validUserinfo = (s: string): boolean => /^[A-Za-z0-9\-._:~!$&'()*+,;=%@]*$/.test(s)

/** Rejects ASCII that a host may not hold, such as a backslash, which URL parsers read as something else. */
const validHost = (s: string): boolean => /^[^\x00-\x7f]*$/.test(s.replace(/[A-Za-z0-9\-._~!$&'()*+,;=:[\]<>"%]/g, ""))

/** The scheme and host as written, or undefined for a URL with control characters, bad userinfo or no host. */
const schemeAndHost = (raw: string): { readonly scheme: string; readonly host: string } | undefined => {
  if (/[\x00-\x1f\x7f]/.test(raw)) return undefined
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/.exec(raw)
  if (m === null) return undefined
  const authority = m[2] ?? ""
  const at = authority.lastIndexOf("@")
  if (at >= 0 && !validUserinfo(authority.slice(0, at))) return undefined
  const host = authority.slice(at + 1)
  if (host === "" || !validHost(host)) return undefined
  return { scheme: (m[1] ?? "").toLowerCase(), host }
}

/** The host without its port or IPv6 brackets. */
const hostnameOf = (host: string): string => {
  if (host.startsWith("[")) {
    const end = host.indexOf("]")
    return end < 0 ? host.slice(1) : host.slice(1, end)
  }
  const colon = host.lastIndexOf(":")
  return colon < 0 ? host : host.slice(0, colon)
}

const allowedHost = (scheme: string, hostname: string): boolean => {
  if (scheme === "https") return true
  if (scheme !== "http") return false
  if (hostname.toLowerCase() === "localhost") return true
  const ip = parseAddr(hostname)
  return ip !== undefined && isLoopback(ip)
}

/**
 * HTTPS, or plain HTTP only to this computer. The URL as written and the URL as fetched must both
 * allow it, so the two can never disagree about where it goes.
 */
export const allowedURL = (raw: string): boolean => {
  const u = schemeAndHost(raw)
  if (u === undefined || !allowedHost(u.scheme, hostnameOf(u.host))) return false
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  return parsed.host !== "" && allowedHost(parsed.protocol.replace(/:$/, ""), hostnameOf(parsed.hostname))
}

const REDIRECT = [301, 302, 303, 307, 308]
const MAX_REDIRECTS = 5

const agents = makeAgents()

/**
 * The upgrade's client: the environment's proxy, no compression asked for (when direct), and
 * redirects followed only to HTTPS or this computer, at most four.
 */
export const makeFetch = (): Fetch => async (raw, init) => {
  let u = new URL(raw)
  for (let hop = 0; ; hop++) {
    const proxy = proxyFor(u)
    const res = await (proxy !== undefined
      ? fetch(u, { headers: init.headers, redirect: "manual", proxy: proxy.href, signal: init.signal })
      : nodeRequest({ url: u, method: "GET", headers: init.headers, body: undefined, signal: init.signal, agents }))
    const location = res.headers.get("location")
    if (location === null || !REDIRECT.includes(res.status)) return res
    await res.body?.cancel()
    const next = new URL(location, u)
    if (!allowedURL(next.href)) {
      throw new UrlError({
        op: "Get",
        url: next.href,
        cause: new Error(`refused a redirect to ${next.protocol.replace(/:$/, "")}://${next.host}`)
      })
    }
    if (hop + 1 >= MAX_REDIRECTS)
      throw new UrlError({ op: "Get", url: next.href, cause: new Error("too many redirects") })
    u = next
  }
}

const fetchOf = (s: Source): Fetch => s.fetch ?? makeFetch()

/** A request's failure: `Get "<url>": <reason>`. */
const requestError = (url: string, e: unknown): string =>
  e instanceof UrlError ? e.message : `Get ${quoted(url)}: ${errorText(e)}`

/** What the check found. notModified: the stored answer still stands. */
export interface Latest {
  readonly tag: string
  readonly url: string
  readonly etag: string
  readonly notModified: boolean
}

/** GitHub saying not now. */
export class RateLimited extends Data.TaggedError("RateLimited")<{ readonly reset: Date | undefined }> {
  override get message() {
    if (this.reset === undefined) return "GitHub's rate limit was reached. Try again later"
    return "GitHub's rate limit was reached. It resets at " + rfc3339Local(this.reset.getTime())
  }
}

const readRelease = jsonReader(Schema.Struct({ tag_name: text, html_url: text }))

const MAX_RELEASE_BYTES = 4 << 20

/**
 * The one request the check makes. It sends Accept and User-Agent, and the stored ETag when there is
 * one: no version, query, cookie or token. Ten seconds at most.
 */
export const latest = Effect.fn("upgrade.latest")(function* (s: Source, etag: string) {
  if (!allowedURL(s.api)) return yield* fail(`refused to check ${quoted(s.api)}: it must be HTTPS`)
  const unreachable = (e: unknown) => fail(`could not reach GitHub: ${requestError(s.api, e)}`, e)
  const headers = new Headers({ Accept: "application/vnd.github+json", "User-Agent": "local-base" })
  if (etag !== "") headers.set("If-None-Match", etag)
  const ask = Effect.gen(function* () {
    const res = yield* Effect.acquireRelease(
      Effect.tryPromise({ try: (signal) => fetchOf(s)(s.api, { headers, signal }), catch: unreachable }),
      (r) => Effect.promise(async () => r.body?.cancel().catch(() => {})),
      { interruptible: true }
    )
    if (res.status === 304) return { tag: "", url: "", etag, notModified: true } satisfies Latest
    if (res.status === 429 || (res.status === 403 && res.headers.get("X-RateLimit-Remaining") === "0")) {
      const at = res.headers.get("X-RateLimit-Reset") ?? ""
      return yield* new RateLimited({ reset: /^\d+$/.test(at) ? new Date(Number(at) * 1000) : undefined })
    }
    if (res.status !== 200) return yield* fail(`GitHub answered HTTP ${res.status}`)
    const bytes = yield* readBounded(res, MAX_RELEASE_BYTES).pipe(
      Effect.mapError((e) => fail("GitHub's answer could not be read", e))
    )
    const body = readRelease(bytes)
    if (Result.isFailure(body)) return yield* fail("GitHub's answer could not be read")
    return {
      tag: body.success.tag_name,
      url: body.success.html_url,
      etag: res.headers.get("ETag") ?? "",
      notModified: false
    } satisfies Latest
  })
  return yield* ask.pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: CHECK_TIMEOUT,
      orElse: () => Effect.fail(unreachable(new Error("it took too long")))
    })
  )
})

const lastSegment = (raw: string): string => {
  const path = raw.replace(/[?#].*$/, "")
  return path.slice(path.lastIndexOf("/") + 1)
}

/** A successful response for the file at raw, which fails when it stalls. Its unread body is cancelled when the scope closes. */
const download = (s: Source, raw: string) =>
  Effect.gen(function* () {
    if (!allowedURL(raw)) return yield* fail(`refused to download from ${quoted(raw)}: it must be HTTPS`)
    const name = lastSegment(raw)
    const headers = new Headers({ "User-Agent": "local-base" })
    const get = idleFetch(
      (_, init) => fetchOf(s)(raw, { headers, signal: init?.signal ?? new AbortController().signal }),
      yield* idleTimeout
    )
    const res = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: (signal) => get(raw, { signal }),
        catch: (e) => fail(`could not download ${name}: ${requestError(raw, e)}`, e)
      }),
      (r) => Effect.promise(async () => r.body?.cancel().catch(() => {})),
      { interruptible: true }
    )
    if (res.status !== 200) return yield* fail(`could not download ${name}: HTTP ${res.status}`)
    return res
  })

/** Downloads raw whole, refusing more than limit bytes. */
export const fetchBytes = (s: Source, raw: string, limit: number) =>
  Effect.scoped(
    Effect.flatMap(download(s, raw), (res) =>
      readBounded(res, limit).pipe(
        Effect.mapError((e) =>
          e._tag === "BodyTooLargeError"
            ? fail(`${lastSegment(raw)} is over the size limit`, e)
            : fail(`could not download ${lastSegment(raw)}: ${errorText(e.cause)}`, e)
        )
      )
    )
  )

/** Streams raw into sink, refusing more than limit bytes: an archive is too large to hold. */
const downloadTo = (s: Source, raw: string, limit: number, sink: (chunk: Uint8Array) => void) =>
  Effect.scoped(
    Effect.gen(function* () {
      const res = yield* download(s, raw)
      const name = lastSegment(raw)
      let size = 0
      yield* Effect.tryPromise({
        try: async (signal) => {
          for await (const chunk of res.body ?? []) {
            size += chunk.length
            if (size > limit || signal.aborted) return
            sink(chunk)
          }
        },
        catch: (e) => fail(`could not download ${name}: ${errorText(e)}`, e)
      })
      if (size > limit) return yield* fail(`${name} is over the size limit`)
    })
  )

// ---- comparing versions -------------------------------------------------------------------------

const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/
const MAX_INT = 2n ** 63n - 1n

/** The three numbers, each within an int64. */
const parts = (re: RegExp, s: string): [bigint, bigint, bigint] | undefined => {
  const m = re.exec(s)
  if (m === null) return undefined
  const out: [bigint, bigint, bigint] = [BigInt(m[1] ?? ""), BigInt(m[2] ?? ""), BigInt(m[3] ?? "")]
  return out.every((n) => n <= MAX_INT) ? out : undefined
}

const less = (a: ReadonlyArray<bigint>, b: ReadonlyArray<bigint>): boolean => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return (a[i] ?? 0n) < (b[i] ?? 0n)
  return false
}

const same = (a: ReadonlyArray<bigint>, b: ReadonlyArray<bigint>) => a.every((x, i) => x === b[i])

/**
 * What a tag means for the running version. known is false for anything that is not vX.Y.Z (a
 * runtime package's tag, for one), or a current version that is not a release.
 */
export interface Comparison {
  readonly newer: boolean
  readonly known: boolean
}

/** Looks at the tag on this computer. Neither value is sent anywhere. */
export const compare = (current: string, tag: string): Comparison => {
  const cur = parts(VERSION_RE, current)
  const got = parts(TAG_RE, tag)
  if (cur === undefined || got === undefined) return { newer: false, known: false }
  return { newer: less(cur, got), known: true }
}

/**
 * Whether to go from current to target, and if not why: "unknown", "same" or "downgrade". A
 * downgrade needs asking for by name, so a replayed old release cannot walk someone back, even a
 * properly signed one.
 */
export const decideVersion = (
  current: string,
  target: string,
  allowDowngrade: boolean
): { readonly proceed: boolean; readonly kind: string } => {
  const cur = parts(VERSION_RE, current)
  const got = parts(VERSION_RE, target)
  if (cur === undefined || got === undefined) return { proceed: false, kind: "unknown" }
  if (same(cur, got)) return { proceed: false, kind: "same" }
  if (less(got, cur) && !allowDowngrade) return { proceed: false, kind: "downgrade" }
  return { proceed: true, kind: "" }
}

// ---- preparing a candidate ----------------------------------------------------------------------

/** A verified binary, beside the installed one, ready to swap in. */
export interface Candidate {
  readonly path: string
  readonly dir: string
  readonly version: string
  readonly sha256: string
  readonly keyId: string
}

/** Deletes a candidate's working directory. */
export const removeCandidate = (c: Candidate): void => removeQuietly(c.dir)

/** Cleanup never replaces the outcome it follows. */
const removeQuietly = (path: string): void => {
  try {
    fs.rmSync(path, { recursive: true, force: true })
  } catch {
    // Best effort.
  }
}

/** What to prepare, and where. dir is the installed binary's directory, so the swap is a rename on one filesystem. */
export interface PrepareOptions<R> {
  readonly tag: string
  readonly goos: string
  readonly goarch: string
  readonly dir: string
  readonly keys: ReadonlyArray<Key>
  /** Runs a file with --version and returns what it says. */
  readonly run: (path: string) => Effect.Effect<string, unknown, R>
  /** Bounds what is taken out of an archive; MAX_BINARY_BYTES when not given (tests). */
  readonly maxBinary?: number
}

/** Runs a file with --version (20 seconds at most) and returns what it says, trimmed. */
export const runVersion = (path: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(path, ["--version"], { stdin: "ignore", stderr: "ignore" }))
      const [out, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode], {
        concurrency: 2
      })
      if (Number(code) !== 0) return yield* fail(`exit status ${Number(code)}`)
      return out.trim()
    })
  ).pipe(
    Effect.timeoutOption(Duration.seconds(20)),
    Effect.flatMap((o) => (Option.isSome(o) ? Effect.succeed(o.value) : Effect.fail(fail("signal: killed")))),
    Effect.mapError((e) => (e instanceof UpgradeError ? e : fail("this computer can't start it", e)))
  )

/** sha256 of a file, as hex. */
export const fileSHA256 = (p: string): string => {
  const h = createHash("sha256")
  const fd = fs.openSync(p, "r")
  try {
    const buf = new Uint8Array(1 << 20)
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null)
      if (n === 0) break
      h.update(buf.subarray(0, n))
    }
  } finally {
    fs.closeSync(fd)
  }
  return h.digest("hex")
}

const WORK_DIR_PREFIX = ".local-base-upgrade-"

/** Removes the downloads of upgrades that were killed: each directory names the process that made it. */
const removeAbandonedDownloads = (dir: string): void => {
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(WORK_DIR_PREFIX)) continue
    const pid = /^(\d+)-/.exec(name.slice(WORK_DIR_PREFIX.length))?.[1]
    if (pid !== undefined && presence(Number(pid)) === 0) removeQuietly(join(dir, name))
  }
}

/**
 * Downloads and verifies a release, and leaves nothing behind if it refuses. The order matters: the
 * signature over checksums.txt is verified before anything in it is read, and the archive against
 * that hash before it is opened.
 */
export const prepare = <R>(s: Source, o: PrepareOptions<R>) =>
  Effect.gen(function* () {
    if (!ready(o.keys)) return yield* new GateError()
    const archive = assetArchive(o.goos, o.goarch)
    const binary = assetBinary(o.goos, o.goarch)
    if (archive === "") return yield* fail(`there is no release for ${o.goos}/${o.goarch}`)
    const want = parts(TAG_RE, o.tag)
    if (want === undefined) return yield* fail(`${quoted(o.tag)} is not a release version`)
    const base = `${s.files}/${o.tag}/`

    const checksums = yield* fetchBytes(s, base + "checksums.txt", MAX_CHECKSUM_BYTES)
    const sig = yield* fetchBytes(s, base + "checksums.txt.sig", MAX_SIGNATURE_BYTES).pipe(
      Effect.mapError((e) => fail(`the release has no signature to verify: ${e.message}`, e))
    )
    const keyId = verifySignature(checksums, sig, o.keys)
    if (keyId instanceof UpgradeError) return yield* keyId
    const wantSum = findChecksum(checksums, archive)
    if (wantSum instanceof UpgradeError) return yield* wantSum

    const dir = yield* Effect.try({
      try: () => {
        removeAbandonedDownloads(o.dir)
        return fs.mkdtempSync(join(o.dir, `${WORK_DIR_PREFIX}${process.pid}-`))
      },
      catch: (e) => fail(`could not write beside the binary: ${errorText(e)}`, e)
    })
    const work = Effect.gen(function* () {
      yield* Effect.try({ try: () => fs.chmodSync(dir, 0o700), catch: (e) => fail(errorText(e), e) })
      const archivePath = join(dir, archive)
      const fd = yield* Effect.try({
        try: () => fs.openSync(archivePath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600),
        catch: (e) => fail(errorText(e), e)
      })
      const h = createHash("sha256")
      // A close error counts only when the download itself went well.
      let closeErr: unknown
      yield* downloadTo(s, base + archive, MAX_ARCHIVE_BYTES, (c) => {
        h.update(c)
        for (let off = 0; off < c.length;) off += fs.writeSync(fd, c, off)
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            closeErr = attempt(() => fs.closeSync(fd))
          })
        )
      )
      if (closeErr !== undefined) return yield* fail(errorText(closeErr), closeErr)
      if (h.digest("hex") !== wantSum) return yield* fail(`${archive} does not match its checksum`)
      const out = join(dir, o.goos === "win32" ? "local-base.new.exe" : "local-base.new")
      const extract = archive.endsWith(".zip") ? extractZip : extractTarGz
      yield* Effect.tryPromise({
        try: () => extract(archivePath, binary, out, o.maxBinary ?? MAX_BINARY_BYTES),
        catch: (e) => (e instanceof ArchiveError ? fail(e.message, e) : fail(errorText(e), e))
      })
      const sum = yield* Effect.try({ try: () => fileSHA256(out), catch: (e) => fail(errorText(e), e) })
      const reported = yield* o
        .run(out)
        .pipe(Effect.mapError((e) => fail(`the downloaded binary did not run: ${errorText(e)}`, e)))
      const got = parts(VERSION_RE, reported.trim())
      if (got === undefined || !same(got, want)) {
        return yield* fail(`the downloaded binary reports ${quoted(reported)}, not ${o.tag}`)
      }
      attempt(() => fs.rmSync(archivePath, { force: true }))
      return { path: out, dir, version: o.tag.replace(/^v/, ""), sha256: sum, keyId } satisfies Candidate
    })
    return yield* work.pipe(Effect.onError(() => Effect.sync(() => removeQuietly(dir))))
  }).pipe(Effect.withSpan("upgrade.prepare"))

// ---- applying -----------------------------------------------------------------------------------

/**
 * What happens to the gateway around a swap. Empty for a root with no gateway: then only the binary
 * changes.
 */
export interface Ops<R = never> {
  /** Stops the gateway cleanly, and confirms it and its backends are gone. */
  readonly stop?: Effect.Effect<void, unknown, R>
  /** Restarts through the binary at the installed path, and waits for readiness. */
  readonly start?: Effect.Effect<void, unknown, R>
  readonly smoke?: Effect.Effect<void, unknown, R>
}

/** An op's outcome: undefined, or what it failed with. */
const call = <R>(op: Effect.Effect<void, unknown, R> | undefined): Effect.Effect<unknown, never, R> =>
  op === undefined
    ? Effect.succeed(undefined)
    : op.pipe(
        Effect.as(undefined),
        Effect.catch((e) => Effect.succeed(e ?? new Error("failed")))
      )

/** {@link call}, which an interruption ends, as a failure of the op. */
const callInterruptibly = <R>(op: Effect.Effect<void, unknown, R> | undefined): Effect.Effect<unknown, never, R> =>
  Effect.map(Effect.exit(Effect.interruptible(call(op))), (exit) =>
    Exit.isSuccess(exit) ? exit.value : new Error("it was interrupted")
  )

/** How an apply failed; rolledBack says the old version was put back automatically. */
export class ApplyError extends Data.TaggedError("ApplyError")<{
  readonly message: string
  readonly rolledBack: boolean
  readonly cause?: unknown
}> {}

/**
 * The new version is running, and smoke did not pass. It can fail for reasons of its own, so this
 * does not roll back.
 */
export class SmokeFailed extends Data.TaggedError("SmokeFailed")<{ readonly err: unknown }> {
  override get message() {
    return "the new version is running, but smoke failed: " + errorText(this.err)
  }
}

const unlinkQuietly = (p: string) => fs.rmSync(p, { force: true })

const copyFile = (from: string, to: string) => {
  const data = fs.readFileSync(from)
  const fd = fs.openSync(to, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o755)
  try {
    for (let off = 0; off < data.length;) off += fs.writeSync(fd, data, off)
  } catch (e) {
    fs.closeSync(fd)
    unlinkQuietly(to)
    throw e
  }
  fs.closeSync(fd)
}

const linkOrCopy = (from: string, to: string) => {
  try {
    fs.linkSync(from, to)
  } catch {
    copyFile(from, to)
  }
}

/** One name for every step that keeps a binary, so the next one removes what a killed one left. */
const TEMPORARY_SUFFIX = ".tmp"

/**
 * Keeps the installed file as <binary>.previous: a hard link and a rename, so the old inode is never
 * touched. A copy if the filesystem has no links.
 */
const keepPrevious = (binary: string) => {
  const previous = binary + PREVIOUS_SUFFIX
  const tmp = previous + TEMPORARY_SUFFIX
  unlinkQuietly(tmp)
  linkOrCopy(binary, tmp)
  try {
    fs.renameSync(tmp, previous)
  } catch (e) {
    unlinkQuietly(tmp)
    throw e
  }
}

/** Puts <binary>.previous in place, and keeps what was there as .previous. Both steps are renames. */
const swapBack = (binary: string) => {
  const previous = binary + PREVIOUS_SUFFIX
  if (process.platform === "win32") return replaceWindows(binary, previous, previous)
  const tmp = previous + TEMPORARY_SUFFIX
  unlinkQuietly(tmp)
  linkOrCopy(binary, tmp)
  try {
    fs.renameSync(previous, binary)
  } catch (e) {
    unlinkQuietly(tmp)
    throw e
  }
  fs.renameSync(tmp, previous)
}

const attempt = (f: () => void): unknown => {
  try {
    f()
    return undefined
  } catch (e) {
    return e
  }
}

/**
 * Replaces the installed binary. Anything before the swap that fails brings the old version back. A
 * new version that does not come up is rolled back automatically (ApplyError.rolledBack). A failed
 * smoke keeps the new version (SmokeFailed). Only smoke can be interrupted: before it, that would leave
 * the gateway stopped.
 */
export const apply = <R>(c: Candidate, binary: string, ops: Ops<R>) =>
  Effect.gen(function* () {
    const stopped = yield* call(ops.stop)
    if (stopped !== undefined) {
      // It may be partly down: bring the old version back, and say both.
      const restarted = yield* call(ops.start)
      if (restarted !== undefined) {
        return yield* new ApplyError({
          message: `could not stop the gateway: ${errorText(stopped)}. The old version did not come back either: ${errorText(restarted)}`,
          rolledBack: false,
          cause: stopped
        })
      }
      return yield* new ApplyError({
        message: `could not stop the gateway, so nothing was changed: ${errorText(stopped)}`,
        rolledBack: false,
        cause: stopped
      })
    }
    const restore = (message: string, cause: unknown) =>
      Effect.gen(function* () {
        const restarted = yield* call(ops.start)
        if (restarted !== undefined) {
          return yield* new ApplyError({
            message: `${message}. The old version did not come back either: ${errorText(restarted)}`,
            rolledBack: false,
            cause
          })
        }
        return yield* new ApplyError({ message, rolledBack: false, cause })
      })
    // What is swapped in is what was verified.
    let sum: string
    try {
      sum = fileSHA256(c.path)
    } catch (e) {
      return yield* restore(`could not read the new binary: ${errorText(e)}`, e)
    }
    if (sum !== c.sha256)
      return yield* restore("the new binary changed after it was verified, so nothing was changed", undefined)
    const kept = process.platform === "win32" ? undefined : attempt(() => keepPrevious(binary))
    if (kept !== undefined) return yield* restore(`could not keep the previous binary: ${errorText(kept)}`, kept)
    const renamed = attempt(() =>
      process.platform === "win32"
        ? replaceWindows(binary, c.path, binary + PREVIOUS_SUFFIX)
        : fs.renameSync(c.path, binary)
    )
    if (renamed !== undefined) return yield* restore(`could not replace the binary: ${errorText(renamed)}`, renamed)
    const started = yield* call(ops.start)
    if (started !== undefined) {
      const back = attempt(() => swapBack(binary))
      if (back !== undefined) {
        return yield* new ApplyError({
          message: `the new version did not start (${errorText(started)}), and rolling back failed: ${errorText(back)}`,
          rolledBack: true,
          cause: back
        })
      }
      const restarted = yield* call(ops.start)
      if (restarted !== undefined) {
        return yield* new ApplyError({
          message: `the new version did not start (${errorText(started)}), so it was rolled back, but the old version did not come back either: ${errorText(restarted)}`,
          rolledBack: true,
          cause: started
        })
      }
      return yield* new ApplyError({
        message: `the new version did not start, so it was rolled back: ${errorText(started)}`,
        rolledBack: true,
        cause: started
      })
    }
    const smoked = yield* callInterruptibly(ops.smoke)
    if (smoked !== undefined) return yield* new SmokeFailed({ err: smoked })
  }).pipe(
    Effect.uninterruptible,
    Effect.ensuring(Effect.sync(() => removeCandidate(c))),
    Effect.withSpan("upgrade.apply")
  )

/**
 * Swaps <binary>.previous back. It can be undone the same way. If the older version will not come up
 * (a database newer than it knows, say), the newer one goes back. Only smoke can be interrupted.
 */
export const rollback = <R>(binary: string, ops: Ops<R>) =>
  Effect.gen(function* () {
    if (!fs.existsSync(binary + PREVIOUS_SUFFIX)) return yield* fail("there is no previous version to go back to")
    const stopped = yield* call(ops.stop)
    if (stopped !== undefined) {
      const restarted = yield* call(ops.start)
      if (restarted !== undefined) {
        return yield* fail(
          `could not stop the gateway: ${errorText(stopped)}. It did not come back either: ${errorText(restarted)}`,
          stopped
        )
      }
      return yield* fail(`could not stop the gateway, so nothing was changed: ${errorText(stopped)}`, stopped)
    }
    const swapped = attempt(() => swapBack(binary))
    if (swapped !== undefined) return yield* fail(errorText(swapped), swapped)
    const started = yield* call(ops.start)
    if (started !== undefined) {
      const forward = attempt(() => swapBack(binary))
      if (forward !== undefined) {
        return yield* fail(
          `the previous version did not start (${errorText(started)}), and going forward again failed: ${errorText(forward)}`,
          forward
        )
      }
      const restarted = yield* call(ops.start)
      if (restarted !== undefined) {
        return yield* fail(
          `the previous version did not start (${errorText(started)}), and neither did this one: ${errorText(restarted)}`,
          started
        )
      }
      return yield* fail(`the previous version did not start, so this version is back: ${errorText(started)}`, started)
    }
    const smoked = yield* callInterruptibly(ops.smoke)
    if (smoked !== undefined) return yield* fail(errorText(smoked), smoked)
  }).pipe(Effect.uninterruptible, Effect.withSpan("upgrade.rollback"))
