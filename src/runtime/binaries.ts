// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Managed runtime executables. A pinned release archive is downloaded, checked against its size and
 * sha256, extracted into staging and published as `<root>/bin/runtimes/<family>/<archive sha256>/`
 * with a receipt (.managed-binaries.json).
 */
import { Context, Effect, Result, Semaphore } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { dirname, join, resolve, sep } from "node:path"
import { cudaComplete, cudaReceipt } from "../windows/cuda.ts"
import pins from "../windows/runtimes.json" with { type: "json" }
import buildPins from "../../assets/runtime/bundled-runtime-manifest.json" with { type: "json" }
import managedPins from "../../assets/runtime/managed-runtime-manifest.json" with { type: "json" }
import { environment, valueOf } from "../conf/environment.ts"
import { idleFetch, timeout as idleTimeout } from "../idle/idle.ts"
import { sha256File } from "../install/install.ts"
import { parse } from "../shared/json.ts"
import { openOwnedRegularSync } from "../safefile/safefile.ts"
import { extractTarGz, extractZip } from "./archive.ts"
import { failure, type RuntimeError } from "./errors.ts"
import { fileExists } from "./files.ts"
import { ARCH } from "./target.ts"
import { errorText } from "../shared/errors.ts"

/** A pinned release of a runtime package. */
export interface ManifestArtifact {
  readonly tag: string
  readonly assetName: string
  readonly url: string
  readonly expectedSizeBytes: number
  readonly sha256: string
  readonly format: string
  readonly stripComponents: number
}

/** One pinned input of a support file. */
export interface SupportSource {
  readonly url: string
  readonly expectedSizeBytes: number
  readonly sha256: string
}

/** A file a runtime needs beside its executable, built from pinned sources and checked. */
export interface SupportFile {
  readonly filename: string
  readonly sha256: string
  /** "copy", or "misaki-gold-first-union": two pinned dictionaries merged, gold first. */
  readonly derivation: string
  readonly sources: ReadonlyArray<SupportSource>
}

interface Manifest {
  readonly targets: ReadonlyArray<{
    readonly platform: string
    readonly architecture: string
    readonly runtimes: Readonly<
      Record<string, (ManifestArtifact & { readonly supportFiles?: ReadonlyArray<SupportFile> }) | undefined>
    >
  }>
}

/** How a runtime is installed. The empty object is how the package runs. */
export interface InstallOptions {
  /** Replaces the build's pins (tests): the manifest's JSON. */
  readonly manifest?: string | undefined
  /** Maps a pinned URL to where it is fetched from (tests); the checksums still apply. */
  readonly fetchURL?: ((url: string) => string) | undefined
}

/** Pins for the runtimes LocalBase builds or repackages itself. */
export const BUILD_PINS: Manifest = buildPins as Manifest
const MANAGED_PINS: Manifest = managedPins as Manifest

/** An executable's runtime package. */
export const EXECUTABLE_FAMILY: Readonly<Record<string, string>> = {
  "llama-server": "llama-server",
  "llama-tts": "llama-server",
  "whisper-server": "whisper-server",
  "sd-server": "sd-server",
  "sd-cli": "sd-server",
  "tts-server": "tts-server",
  crispasr: "crispasr",
  ffmpeg: "ffmpeg"
}

/** The person's own programs, by executable, that replace the managed ones ("" for none). */
export const ownPrograms: Effect.Effect<Readonly<Record<string, string>>> = Effect.all({
  "llama-server": valueOf(environment.llamaServer),
  "whisper-server": valueOf(environment.whisperServer),
  "tts-server": valueOf(environment.ttsServer),
  crispasr: valueOf(environment.crispasr),
  "sd-server": valueOf(environment.sdServer)
})

const executableName = (name: string) => (process.platform === "win32" ? name.replace(/-cuda$/, "") + ".exe" : name)
const target = (m: Manifest) => m.targets.find((t) => t.platform === process.platform && t.architecture === ARCH)

const buildManifest = (o: InstallOptions): Manifest | undefined => {
  if (o.manifest === undefined) return BUILD_PINS
  try {
    return JSON.parse(o.manifest) as Manifest
  } catch {
    return undefined
  }
}

interface Release {
  readonly companion?: ManifestArtifact
  readonly family: string
  readonly artifact: ManifestArtifact
  readonly support: ReadonlyArray<SupportFile>
}

/** The pinned release of an executable's family. */
export const release = (name: string, o: InstallOptions = {}): Release | undefined => {
  const family = EXECUTABLE_FAMILY[name] ?? ""
  if (
    process.platform === "win32" &&
    process.arch === "x64" &&
    Object.hasOwn(pins, name) &&
    !name.endsWith("-cudart")
  ) {
    const artifact = pins[name as keyof typeof pins]
    const support =
      name === "crispasr"
        ? (BUILD_PINS.targets.find((t) => t.platform === "darwin" && t.architecture === "arm64")?.runtimes["crispasr"]
            ?.supportFiles ?? [])
        : []
    const companion =
      name === "llama-server-cuda" ? pins["llama-cudart"] : name === "sd-server-cuda" ? pins["sd-cudart"] : undefined
    return { family: name, artifact, support, ...(companion ? { companion } : {}) }
  }
  const managed = target(MANAGED_PINS)?.runtimes[family]
  if (managed !== undefined) return { family, artifact: managed, support: [] }
  const m = buildManifest(o)
  const built = m === undefined ? undefined : target(m)?.runtimes[family]
  if (built !== undefined) return { family, artifact: built, support: built.supportFiles ?? [] }
  return undefined
}

/** The release an executable is pinned to on this platform. */
export const pinnedTag = (name: string): string | undefined => release(name)?.artifact.tag

/** A managed package for an executable on this platform. */
export const hasPinnedRuntime = (name: string): boolean => release(name) !== undefined

/** An existing executable regular file. */
export const executable = (path: string): boolean => {
  try {
    const st = fs.statSync(path)
    return st.isFile() && (process.platform === "win32" ? path.toLowerCase().endsWith(".exe") : (st.mode & 0o111) !== 0)
  } catch {
    return false
  }
}

/**
 * A managed executable at `<runtimes>/<family>/<pinned sha256>/<name>`. On a platform with no pin, a
 * user-managed executable on PATH (outside `<root>/bin`) is used instead.
 */
export const resolveBinary = (runtimesDir: string, name: string, o: InstallOptions = {}): string | RuntimeError => {
  const r = release(name, o)
  if (r !== undefined) {
    const path = join(runtimesDir, r.family, r.artifact.sha256.toLowerCase(), executableName(name))
    if (fileExists(path) && (!r.companion || cudaComplete(dirname(path), name, r.companion.sha256))) return path
    return failure(`managed ${name} ${r.artifact.tag} is not installed at ${dirname(path)}`)
  }
  const found = Bun.which(name)
  if (found === null) return failure(`${name} is not on PATH and this platform has no managed runtime`)
  if (resolve(found).startsWith(dirname(runtimesDir) + sep)) {
    return failure(`refusing unmanaged ${name} inside the LocalBase bin directory`)
  }
  return found
}

/** Where a pinned support file of an executable lives once installed ("" when there is none). */
export const supportPath = (runtimesDir: string, name: string, filename: string, o: InstallOptions = {}): string => {
  const r = release(name, o)
  if (r === undefined) return ""
  return r.support.some((f) => f.filename === filename)
    ? join(runtimesDir, r.family, r.artifact.sha256.toLowerCase(), filename)
    : ""
}

const supportComplete = Effect.fnUntraced(function* (dir: string, files: ReadonlyArray<SupportFile>) {
  for (const f of files) {
    const sum = yield* sha256File(join(dir, f.filename)).pipe(Effect.orElseSucceed(() => ""))
    if (sum !== f.sha256) return false
  }
  return true
})

/** One install at a time per runtime family; an interrupted caller stops waiting. */
const InstallLocks = Context.Reference<Map<string, Semaphore.Semaphore>>("localbase/runtime/InstallLocks", {
  defaultValue: () => new Map()
})

const lockFor = Effect.fnUntraced(function* (family: string) {
  const locks = yield* InstallLocks
  let lock = locks.get(family)
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1)
    locks.set(family, lock)
  }
  return lock
})

const DOWNLOAD_LIMIT_MS = 30 * 60 * 1000

// Wait for outstanding file handles to close before the staging cleanup runs.
// Windows cannot remove files while their writers are still open.
const withIo = (run: (signal: AbortSignal) => Promise<void>) =>
  Effect.callback<void, RuntimeError>((resume, signal) => {
    const done = run(signal).then(
      () => resume(Effect.void),
      (e) => resume(Effect.fail(failure(errorText(e))))
    )
    return Effect.promise(() => done)
  })
const unpackZip = (path: string, dir: string, pin: ManifestArtifact) =>
  withIo((signal) => extractZip(path, dir, pin.stripComponents, signal)).pipe(
    Effect.mapError((e) => failure("extracting " + pin.assetName + ": " + e.message))
  )

/** Downloads url to dest, checking its size and sha256. */
const fetchVerified = (url: string, dest: string, size: number, want: string, o: InstallOptions) =>
  Effect.gen(function* () {
    const idle = yield* idleTimeout
    yield* withIo(async (signal) => {
      const res = await idleFetch(fetch, idle)(o.fetchURL?.(url) ?? url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_LIMIT_MS)])
      })
      if (res.status !== 200) {
        await res.body?.cancel()
        throw new Error(`download failed: HTTP ${res.status}`)
      }
      const fd = openOwnedRegularSync(dest, fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_TRUNC)
      const h = createHash("sha256")
      let n = 0
      try {
        const reader = res.body?.getReader()
        for (;;) {
          if (reader === undefined) break
          const { done, value } = await reader.read()
          if (done) break
          let chunk = value
          if (n + chunk.length > size + 1) chunk = chunk.subarray(0, size + 1 - n)
          fs.writeFileSync(fd, chunk)
          h.update(chunk)
          n += chunk.length
          if (n > size) {
            await reader.cancel()
            break
          }
        }
      } finally {
        fs.closeSync(fd)
      }
      if (size > 0 && n !== size) throw new Error(`download is ${n} bytes, expected ${size}`)
      const got = h.digest("hex")
      if (got.toLowerCase() !== want.toLowerCase()) throw new Error(`checksum mismatch: expected ${want}, got ${got}`)
    })
  })

/**
 * CrispASR's Kokoro G2P dictionary from the pinned us_gold.json and us_silver.json: every gold entry, then
 * silver entries gold lacks, as compact JSON with a trailing newline (keys in the order gold, then silver).
 */
export const mergeMisaki = (goldPath: string, silverPath: string): string | RuntimeError => {
  const read = (p: string): Record<string, unknown> | RuntimeError => {
    let b: Uint8Array
    try {
      b = fs.readFileSync(p)
    } catch (e) {
      return failure(errorText(e))
    }
    const v = parse(b)
    if (Result.isFailure(v)) return failure(`${p}: ${v.failure.message}`)
    const o = v.success
    if (o === null || typeof o !== "object" || Array.isArray(o)) return failure("dictionary is not a JSON object")
    return o as Record<string, unknown>
  }
  const gold = read(goldPath)
  if (gold instanceof Error) return gold
  const silver = read(silverPath)
  if (silver instanceof Error) return silver
  const merged: Record<string, unknown> = { ...gold }
  for (const k of Object.keys(silver)) if (!Object.hasOwn(merged, k)) merged[k] = silver[k]
  return `${JSON.stringify(merged)}\n`
}

/** Downloads a support file's pinned sources and derives it. */
const buildSupport = (work: string, staging: string, f: SupportFile, o: InstallOptions) =>
  Effect.gen(function* () {
    const inputs: Array<string> = []
    for (const [i, s] of f.sources.entries()) {
      const p = join(work, `support-${i}`)
      yield* fetchVerified(s.url, p, s.expectedSizeBytes, s.sha256, o).pipe(
        Effect.mapError((e) => failure(`support file ${f.filename}: ${e.message}`))
      )
      inputs.push(p)
    }
    let out: Uint8Array | string
    switch (f.derivation) {
      case "copy":
        if (inputs.length !== 1) return yield* failure("copy needs one source")
        out = fs.readFileSync(inputs[0]!)
        break
      case "misaki-gold-first-union": {
        if (inputs.length !== 2) return yield* failure("misaki merge needs gold and silver")
        const m = mergeMisaki(inputs[0]!, inputs[1]!)
        if (m instanceof Error) return yield* m
        out = m
        break
      }
      default:
        return yield* failure(`unknown derivation ${JSON.stringify(f.derivation)}`)
    }
    const got = createHash("sha256").update(out).digest("hex")
    if (got !== f.sha256) {
      return yield* failure(`support file ${f.filename} did not reproduce its pinned checksum (got ${got})`)
    }
    fs.writeFileSync(join(staging, f.filename), out, { mode: 0o600 })
  })

/** The receipt's identity of a file, keys in sorted order. */
const fileIdentity = (p: string): Record<string, number> | null => {
  try {
    const st = fs.statSync(p)
    const ms = st.mtimeMs
    return { ctimeMs: ms, dev: st.dev, ino: st.ino, mtimeMs: ms, size: st.size }
  } catch {
    return null
  }
}

/**
 * A managed executable, installing its pinned release the first time. An install holds its family's lock; a
 * wait for it ends when the caller is interrupted.
 */
export const ensureBinary = (runtimesDir: string, name: string, o: InstallOptions = {}) =>
  Effect.gen(function* () {
    const r = release(name, o)
    if (r === undefined) {
      const p = resolveBinary(runtimesDir, name, o)
      return p instanceof Error ? yield* p : p
    }
    const ready = resolveBinary(runtimesDir, name, o)
    if (typeof ready === "string" && (yield* supportComplete(dirname(ready), r.support))) return ready
    return yield* (yield* lockFor(r.family)).withPermits(1)(install(runtimesDir, name, r, o))
  }).pipe(Effect.withSpan("runtime.ensureBinary", { attributes: { name } }))

const install = (runtimesDir: string, name: string, r: Release, o: InstallOptions) =>
  Effect.gen(function* () {
    const rel = r.artifact
    const packageDir = join(runtimesDir, r.family, rel.sha256.toLowerCase())
    const filename = executableName(name)
    const dest = join(packageDir, filename)
    if (typeof resolveBinary(runtimesDir, name, o) === "string" && (yield* supportComplete(packageDir, r.support))) {
      return dest
    }
    const work = yield* Effect.try({
      try: () => {
        fs.mkdirSync(dirname(packageDir), { recursive: true, mode: 0o700 })
        return fs.mkdtempSync(join(dirname(packageDir), ".install-"))
      },
      catch: (e) => failure(errorText(e))
    })
    return yield* Effect.gen(function* () {
      const archive = join(work, rel.assetName)
      yield* fetchVerified(rel.url, archive, rel.expectedSizeBytes, rel.sha256, o).pipe(
        Effect.mapError((e) => failure(`installing ${name} ${rel.tag}: ${e.message}`))
      )
      const staging = join(work, "package")
      fs.mkdirSync(staging, { mode: 0o700 })
      let err: RuntimeError | undefined
      switch (rel.format) {
        case "binary":
          fs.renameSync(archive, join(staging, filename))
          break
        case "tar.gz":
          err = extractTarGz(archive, staging, rel.stripComponents)
          break
        case "zip":
          yield* unpackZip(archive, staging, rel)
          break
        default:
          err = failure(`unsupported archive format ${JSON.stringify(rel.format)}`)
      }
      if (err !== undefined) return yield* failure(`extracting ${rel.assetName}: ${err.message}`)
      if (!fileExists(join(staging, filename))) {
        return yield* failure(`${name} was not found after extracting ${rel.assetName}`)
      }
      if (r.companion) {
        const a = r.companion,
          file = join(work, a.assetName)
        yield* fetchVerified(a.url, file, a.expectedSizeBytes, a.sha256, o)
        yield* unpackZip(file, staging, a)
      }
      for (const f of r.support) yield* buildSupport(work, staging, f, o)
      const exe = join(staging, filename)
      if (process.platform !== "win32") fs.chmodSync(exe, fs.statSync(exe).mode | 0o111)
      const sum = yield* sha256File(exe).pipe(Effect.mapError(() => failure(`reading ${exe}`)))
      const receipt = {
        runtimes: {
          [name]: {
            assetName: rel.assetName,
            ...(r.companion ? { cuda: cudaReceipt(staging, r.companion.sha256) } : {}),
            authoritativeSha256: rel.sha256,
            binarySha256: sum,
            expectedSizeBytes: rel.expectedSizeBytes,
            file: fileIdentity(exe),
            format: rel.format,
            stripComponents: rel.stripComponents,
            tag: rel.tag,
            url: rel.url
          }
        },
        version: 1
      }
      fs.writeFileSync(join(staging, ".managed-binaries.json"), JSON.stringify(receipt, null, 2), { mode: 0o600 })
      fs.rmSync(packageDir, { recursive: true, force: true })
      fs.renameSync(staging, packageDir)
      return dest
    }).pipe(
      Effect.catchDefect((e) => Effect.fail(failure(errorText(e)))),
      Effect.ensuring(Effect.sync(() => fs.rmSync(work, { recursive: true, force: true })))
    )
  })
