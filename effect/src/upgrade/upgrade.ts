// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Finding, verifying and installing a release of this binary (internal/upgrade/upgrade.go, DESIGN
 * §33). The check sends nothing about this computer. A release is only installed if a compiled-in
 * key signed its checksums, and nothing is written over the running binary: it is replaced by a
 * rename, and the old file is kept for rollback.
 */
import releaseKeys from "../../../internal/upgrade/release-keys.json" with { type: "json" }
import { Config, Data, Duration, Effect, Option, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { createHash, createPublicKey, verify } from "node:crypto"
import { replaceWindows } from "../windows/replace.ts"
import * as fs from "node:fs"
import { join } from "node:path"
import * as J from "../models/gojson.ts"
import { makeAgents, nodeRequest } from "../localhttp/nodeFetch.ts"
import { isLoopback, parseAddr } from "../netguard/addr.ts"
import { proxyFor, UrlError } from "../netguard/netguard.ts"
import { goQuote } from "../termsafe/termsafe.ts"
import { ArchiveError, extractTarGz, extractZip } from "./archive.ts"
import { extraKeys } from "./testkey.ts"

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

/** Why an upgrade step refused or failed: Go's error text. */
export class UpgradeError extends Data.TaggedError("UpgradeError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

/** This build cannot verify a release, so it will not install one. */
export class GateError extends Data.TaggedError("GateError")<{}> {
  override get message() {
    if (process.platform === "win32")
      return "signature verification required: this build has no release signing key. Use upgrade --check, then verify and extract the Windows ZIP manually."
    return "signature verification required: this build has no release signing key, so it cannot verify a release and will not install one. `local-base upgrade --check` still works. To keep the Effect build, run LOCALBASE_VARIANT=effect sh install.sh from a verified release."
  }
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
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

/** Embedded at build time, shared with the Go distribution. */
export const RELEASE_KEYS: ReadonlyArray<Key> = releaseKeys

/** What this build accepts: RELEASE_KEYS and, only in a build defined with a test key, that key. */
export const trustedKeys = (): Array<Key> => [...RELEASE_KEYS, ...extraKeys()]

/** Whether any listed key can verify a release. */
export const ready = (keys: ReadonlyArray<Key>): boolean => keys.some((k) => k.revoked !== true)

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** base64.StdEncoding.DecodeString: the bytes, or undefined for anything it refuses. */
export const decodeBase64 = (s: string): Uint8Array | undefined =>
  BASE64.test(s) ? new Uint8Array(Buffer.from(s, "base64")) : undefined

/** unicode.IsSpace, which strings.Fields splits on. */
const GO_SPACE = new RegExp(
  "[" +
    [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000]
      .map((c) => String.fromCharCode(c))
      .join("") +
    String.fromCharCode(0x2000) +
    "-" +
    String.fromCharCode(0x200a) +
    "]+"
)

/** strings.Fields. */
export const fields = (s: string): Array<string> => s.split(GO_SPACE).filter((f) => f !== "")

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

/** Unix releases also carry Go binaries. Always stay on the installed implementation. */
export const assetArchive = (goos: string, goarch: string): string => {
  if (goos === "win32" && goarch === "amd64") return "local-base-windows-x64.zip"
  const target = assetTarget(goos, goarch)
  if (target === "") return ""
  return "local-base-effect-" + target + (goos === "darwin" ? ".zip" : ".tar.gz")
}

/** Go's GOOS and GOARCH of this process. */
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
  const files = yield* Config.String("LOCALBASE_RELEASE_URL").pipe(Config.withDefault(""))
  const api = yield* Config.String("LOCALBASE_RELEASE_API_URL").pipe(Config.withDefault(""))
  return {
    api: api !== "" ? api : DEFAULT_API,
    files: files !== "" ? files.replace(/\/$/, "") : DEFAULT_FILES
  } satisfies Source
})

/** Go's validUserinfo: the characters url.Parse accepts before the '@'. */
const validUserinfo = (s: string): boolean => /^[A-Za-z0-9\-._:~!$&'()*+,;=%@]*$/.test(s)

/**
 * The ASCII characters url.Parse accepts in a host (shouldEscape in encodeHost mode). Anything else,
 * a backslash in particular, Go refuses while WHATWG's URL quietly reads it as something else.
 */
const validHost = (s: string): boolean => /^[^\x00-\x7f]*$/.test(s.replace(/[A-Za-z0-9\-._~!$&'()*+,;=:[\]<>"%]/g, ""))

/**
 * The scheme and host of a URL as Go's url.Parse reads them, or undefined when Go would refuse it or
 * it has no host. Go refuses control characters anywhere and invalid userinfo or host characters.
 */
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

/** url.URL.Hostname: the host without its port or IPv6 brackets. */
const hostnameOf = (host: string): string => {
  if (host.startsWith("[")) {
    const end = host.indexOf("]")
    return end < 0 ? host.slice(1) : host.slice(1, end)
  }
  const colon = host.lastIndexOf(":")
  return colon < 0 ? host : host.slice(0, colon)
}

/** Go's decision for a scheme and a url.URL.Hostname. */
const allowedHost = (scheme: string, hostname: string): boolean => {
  if (scheme === "https") return true
  if (scheme !== "http") return false
  if (hostname.toLowerCase() === "localhost") return true
  const ip = parseAddr(hostname)
  return ip !== undefined && isLoopback(ip)
}

/**
 * HTTPS, or plain HTTP only to this computer. Go's reading of raw must allow it, and so must the URL
 * that is actually fetched (WHATWG's reading), so the two can never disagree about where it goes.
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
 * The upgrade's client (Go's NewClient): the environment's proxy, no compression asked for (when
 * direct), and redirects followed only to HTTPS or this computer, at most four.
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

/** A request's failure as Go's client words it: `Get "<url>": <reason>`. */
const requestError = (url: string, e: unknown): string =>
  e instanceof UrlError ? e.message : `Get ${goQuote(url)}: ${errorText(e)}`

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
    return "GitHub's rate limit was reached. It resets at " + rfc1123Local(this.reset)
  }
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const two = (n: number) => String(n).padStart(2, "0")

/** time.Time.Local().Format(time.RFC1123): "Mon, 02 Jan 2006 15:04:05 MST". */
export const rfc1123Local = (d: Date): string => {
  const zone =
    new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(d).find((p) => p.type === "timeZoneName")
      ?.value ?? "UTC"
  return `${DAYS[d.getDay()]}, ${two(d.getDate())} ${MONTHS[d.getMonth()]} ${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${zone}`
}

const releaseCodec = J.struct<{ readonly tag_name: string; readonly html_url: string }>("", "struct {...}", {
  tag_name: J.field(J.string),
  html_url: J.field(J.string)
})

/** Reads a body, refusing more than limit bytes: the bytes, or undefined when over. */
const readLimited = async (res: Response, limit: number, sink?: (chunk: Uint8Array) => void): Promise<number> => {
  let n = 0
  const reader = res.body?.getReader()
  if (reader === undefined) return 0
  try {
    for (;;) {
      const r = await reader.read()
      if (r.done) return n
      const room = limit + 1 - n
      const chunk = r.value.length > room ? r.value.subarray(0, room) : r.value
      n += chunk.length
      sink?.(chunk)
      if (n > limit) return n
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

/**
 * The one request the check makes. It sends Accept and User-Agent, and the stored ETag when there is
 * one: no version, query, cookie or token. Ten seconds at most.
 */
export const latest = Effect.fn("upgrade.latest")(function* (s: Source, etag: string) {
  if (!allowedURL(s.api)) return yield* fail(`refused to check ${goQuote(s.api)}: it must be HTTPS`)
  const f = fetchOf(s)
  const answer = Effect.tryPromise({
    try: async (signal): Promise<Latest | RateLimited | UpgradeError> => {
      const headers = new Headers({ Accept: "application/vnd.github+json", "User-Agent": "local-base" })
      if (etag !== "") headers.set("If-None-Match", etag)
      let res: Response
      try {
        res = await f(s.api, { headers, signal })
      } catch (e) {
        return fail(`could not reach GitHub: ${requestError(s.api, e)}`, e)
      }
      try {
        if (res.status === 304) return { tag: "", url: "", etag, notModified: true }
        if (res.status === 429 || (res.status === 403 && res.headers.get("X-RateLimit-Remaining") === "0")) {
          const reset = /^[+-]?\d+$/.test(res.headers.get("X-RateLimit-Reset") ?? "")
            ? new Date(Number(res.headers.get("X-RateLimit-Reset")) * 1000)
            : undefined
          return new RateLimited({ reset })
        }
        if (res.status !== 200) return fail(`GitHub answered HTTP ${res.status}`)
        const chunks: Array<Uint8Array> = []
        await readLimited(res, 4 << 20, (c) => chunks.push(c))
        // Go's Decoder reads the first value of what it was given, up to 4 MiB.
        const body = J.decode(Buffer.concat(chunks), releaseCodec)
        if (body.err !== undefined) return fail("GitHub's answer could not be read")
        return {
          tag: body.value.tag_name,
          url: body.value.html_url,
          etag: res.headers.get("ETag") ?? "",
          notModified: false
        }
      } finally {
        await res.body?.cancel().catch(() => {})
      }
    },
    catch: (e) => fail(`could not reach GitHub: ${requestError(s.api, e)}`, e)
  }).pipe(
    Effect.timeoutOrElse({
      duration: CHECK_TIMEOUT,
      orElse: () =>
        Effect.succeed(fail(`could not reach GitHub: ${requestError(s.api, new Error("context deadline exceeded"))}`))
    })
  )
  const r = yield* answer
  if (r instanceof UpgradeError || r instanceof RateLimited) return yield* r
  return r
})

const lastSegment = (raw: string): string => {
  const path = raw.replace(/[?#].*$/, "")
  return path.slice(path.lastIndexOf("/") + 1)
}

/** Downloads raw into sink, refusing more than limit bytes (Go's Source.fetch). */
const fetchInto = (s: Source, raw: string, limit: number, sink: (chunk: Uint8Array) => void) =>
  Effect.gen(function* () {
    if (!allowedURL(raw)) return yield* fail(`refused to download from ${goQuote(raw)}: it must be HTTPS`)
    const f = fetchOf(s)
    const name = lastSegment(raw)
    const r = yield* Effect.tryPromise({
      try: async (signal): Promise<UpgradeError | undefined> => {
        let res: Response
        try {
          res = await f(raw, { headers: new Headers({ "User-Agent": "local-base" }), signal })
        } catch (e) {
          return fail(`could not download ${name}: ${requestError(raw, e)}`, e)
        }
        if (res.status !== 200) {
          await res.body?.cancel().catch(() => {})
          return fail(`could not download ${name}: HTTP ${res.status}`)
        }
        const n = await readLimited(res, limit, sink)
        return n > limit ? fail(`${name} is over the size limit`) : undefined
      },
      catch: (e) => fail(`could not download ${name}: ${errorText(e)}`, e)
    })
    if (r !== undefined) return yield* r
  })

/** Downloads raw whole, refusing more than limit bytes. */
export const fetchBytes = (s: Source, raw: string, limit: number) =>
  Effect.gen(function* () {
    const chunks: Array<Uint8Array> = []
    yield* fetchInto(s, raw, limit, (c) => chunks.push(c))
    return new Uint8Array(Buffer.concat(chunks))
  })

// ---- comparing versions -------------------------------------------------------------------------

const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/
const MAX_INT = 2n ** 63n - 1n

/** The three numbers, as strconv.Atoi takes them (an int64 on the 64-bit platforms released). */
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

/** Go's os.RemoveAll with its error dropped: cleanup never replaces the outcome it follows. */
const removeQuietly = (path: string): void => {
  try {
    fs.rmSync(path, { recursive: true, force: true })
  } catch {
    // Best effort, as in Go.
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
    Effect.mapError((e) => (e instanceof UpgradeError ? e : fail(errorText(e), e)))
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
    if (want === undefined) return yield* fail(`${goQuote(o.tag)} is not a release version`)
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
      try: () => fs.mkdtempSync(join(o.dir, ".local-base-upgrade-")),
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
      // As in Go, a close error counts only when the download itself went well.
      let closeErr: unknown
      yield* fetchInto(s, base + archive, MAX_ARCHIVE_BYTES, (c) => {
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
        return yield* fail(`the downloaded binary reports ${goQuote(reported)}, not ${o.tag}`)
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
  /**
   * Runs once a rollback has the previous version in place and started, before smoke. Not if the
   * gateway couldn't be stopped, the swap failed, or the previous version didn't start and this
   * one came back.
   */
  readonly onPrevious?: Effect.Effect<void, unknown, R>
}

/** An op's outcome: undefined, or what it failed with. */
const call = <R>(op: Effect.Effect<void, unknown, R> | undefined): Effect.Effect<unknown, never, R> =>
  op === undefined
    ? Effect.succeed(undefined)
    : op.pipe(
        Effect.as(undefined),
        Effect.catch((e) => Effect.succeed(e ?? new Error("failed")))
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

/**
 * Keeps the installed file as <binary>.previous: a hard link and a rename, so the old inode is never
 * touched. A copy if the filesystem has no links.
 */
const keepPrevious = (binary: string) => {
  const previous = binary + PREVIOUS_SUFFIX
  const tmp = previous + ".tmp"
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
  const tmp = binary + ".rollback.tmp"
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
 * smoke keeps the new version (SmokeFailed).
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
    const smoked = yield* call(ops.smoke)
    if (smoked !== undefined) return yield* new SmokeFailed({ err: smoked })
  }).pipe(Effect.ensuring(Effect.sync(() => removeCandidate(c))), Effect.withSpan("upgrade.apply"))

/**
 * Swaps <binary>.previous back. It can be undone the same way. If the older version will not come up
 * (a database newer than it knows, say), the newer one goes back.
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
    const previous = yield* call(ops.onPrevious)
    if (previous !== undefined) return yield* fail(errorText(previous), previous)
    const smoked = yield* call(ops.smoke)
    if (smoked !== undefined) return yield* fail(errorText(smoked), smoked)
  }).pipe(Effect.withSpan("upgrade.rollback"))
