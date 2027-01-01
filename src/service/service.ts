// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The LocalBase user service: a launchd agent on macOS or a systemd user unit on
 * Linux.
 *
 * This module holds the service's identity, its manifest and its definition; manager.ts runs
 * launchctl and systemctl, and status.ts reads what the gateway says.
 */
import { variablesForService, platformVariable } from "../conf/environment.ts"
import { taskFile, TASK_MANAGER } from "../windows/task.ts"
import { Effect } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { marshal } from "../shared/json.ts"
import { evalSymlinks, hash } from "../root/canonical.ts"
import { FileSystemError, openOwnedRegular, UnsafeFileError, writePrivateChecked } from "../safefile/safefile.ts"
import { ServiceError } from "./errors.ts"
import { type Invocation, type Metadata, renderLaunchd, renderSystemd, serveCommand, systemdProblem } from "./render.ts"

export { ServiceError, StillRunningError } from "./errors.ts"
export {
  domain,
  type Invocation,
  type LaunchctlState,
  type Metadata,
  parseLaunchctl,
  parseLaunchdEnabled,
  quoteSystemd,
  renderLaunchd,
  renderLaunchdWith,
  renderSystemd,
  target
} from "./render.ts"

const sys = <A>(path: string, f: () => A): Effect.Effect<A, FileSystemError> =>
  Effect.try({ try: f, catch: (e) => FileSystemError.from(path, e) })

export const metadataFor = Effect.fnUntraced(function* (rootDir: string) {
  const platform = process.platform
  if (platform === "win32") {
    const serviceId = "LocalBase-" + hash(rootDir)
    return {
      root: rootDir,
      platform,
      manager: TASK_MANAGER,
      serviceId,
      unitName: serviceId,
      definitionPath: taskFile(rootDir)
    } satisfies Metadata
  }
  if (platform !== "darwin" && platform !== "linux") {
    return yield* new ServiceError({
      message: `User service management is supported on macOS (launchd) and Linux (systemd --user). On ${platform}, run LocalBase in the foreground: ${serveCommand(rootDir)}`
    })
  }
  const h = hash(rootDir)
  const serviceId = "com.localbase.gateway." + h
  const unitName = "local-base-gateway-" + h + ".service"
  const home = yield* platformVariable("HOME")
  if (platform === "darwin") {
    return {
      root: rootDir,
      platform,
      manager: "launchd",
      serviceId,
      unitName,
      definitionPath: join(home, "Library", "LaunchAgents", serviceId + ".plist")
    } satisfies Metadata
  }
  let cfgHome = yield* platformVariable("XDG_CONFIG_HOME")
  if (cfgHome === "") cfgHome = join(home, ".config")
  return {
    root: rootDir,
    platform,
    manager: "systemd-user",
    serviceId,
    unitName,
    definitionPath: join(cfgHome, "systemd", "user", unitName)
  } satisfies Metadata
})

/** `<root>/service/manifest.json`. */
export interface Manifest {
  readonly version: number
  readonly root: string
  readonly rootHash: string
  readonly manager: string
  readonly serviceId: string
  readonly definitionPath: string
  readonly definitionFingerprint: string
  readonly serviceToken: string
  readonly invocation: Invocation
}

export const manifestPath = (rootDir: string): string => join(rootDir, "service", "manifest.json")

const MANIFEST_FIELDS = [
  "version",
  "root",
  "rootHash",
  "manager",
  "serviceId",
  "definitionPath",
  "definitionFingerprint",
  "serviceToken",
  "invocation"
] as const
const INVOCATION_FIELDS = ["program", "arguments", "serviceToken"] as const

class Bad extends Error {}

/**
 * A JSON object's keys matched to the expected fields, exactly or else ignoring case; any other key is
 * refused.
 */
const fields = <K extends string>(v: unknown, names: ReadonlyArray<K>): Partial<Record<K, unknown>> => {
  if (v === null) return {}
  if (typeof v !== "object" || Array.isArray(v)) throw new Bad()
  const out: Partial<Record<K, unknown>> = {}
  for (const [k, value] of Object.entries(v)) {
    const name = names.find((n) => n === k) ?? names.find((n) => n.toLowerCase() === k.toLowerCase())
    if (name === undefined) throw new Bad()
    out[name] = value
  }
  return out
}
const str = (v: unknown): string => {
  if (v === undefined || v === null) return ""
  if (typeof v !== "string") throw new Bad()
  return v
}
const int = (v: unknown): number => {
  if (v === undefined || v === null) return 0
  if (typeof v !== "number" || !Number.isInteger(v)) throw new Bad()
  return v
}
const strings = (v: unknown): Array<string> => {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) throw new Bad()
  return v.map(str)
}

const decodeManifest = (text: string): Manifest | undefined => {
  try {
    const m = fields(JSON.parse(text), MANIFEST_FIELDS)
    const inv = fields(m.invocation, INVOCATION_FIELDS)
    const serviceToken = str(inv.serviceToken)
    return {
      version: int(m.version),
      root: str(m.root),
      rootHash: str(m.rootHash),
      manager: str(m.manager),
      serviceId: str(m.serviceId),
      definitionPath: str(m.definitionPath),
      definitionFingerprint: str(m.definitionFingerprint),
      serviceToken: str(m.serviceToken),
      invocation: {
        program: str(inv.program),
        arguments: strings(inv.arguments),
        ...(serviceToken !== "" ? { serviceToken } : {})
      }
    }
  } catch {
    return undefined
  }
}

export type ManifestState =
  | { readonly state: "missing"; readonly manifest: undefined }
  | { readonly state: "invalid"; readonly manifest: undefined }
  | { readonly state: "valid"; readonly manifest: Manifest }

/** The root's manifest: missing, valid (with it) or invalid. */
export const readManifest = (rootDir: string): ManifestState => {
  let text: string
  try {
    text = fs.readFileSync(manifestPath(rootDir), "utf8")
  } catch (e) {
    if (FileSystemError.from(manifestPath(rootDir), e).code === "ENOENT")
      return { state: "missing", manifest: undefined }
    return { state: "invalid", manifest: undefined }
  }
  const m = decodeManifest(text)
  if (m === undefined || m.version !== 1 || m.serviceToken === "" || m.invocation.program === "") {
    return { state: "invalid", manifest: undefined }
  }
  return { state: "valid", manifest: m }
}

/** What the service on this root runs, or undefined with no valid manifest. */
export const installedInvocation = (rootDir: string): Invocation | undefined => {
  const m = readManifest(rootDir)
  return m.state === "valid"
    ? { program: m.manifest.invocation.program, arguments: m.manifest.invocation.arguments }
    : undefined
}

export const fingerprint = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex")

/** Whether this process is a compiled binary rather than `bun` running a script. */
const compiled = () => Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN/")

/** Homebrew deletes a version's own directory when it upgrades, and moves its `opt` link to the new one. */
export const lastingPath = (executable: string): string => executable.replace(/\/Cellar\/([^/]+)\/[^/]+\//, "/opt/$1/")

/**
 * This executable serving the root. A compiled binary is the program; run from source,
 * the program is bun and the entry script comes first in the arguments.
 */
export const resolveInvocation = Effect.fnUntraced(function* (rootDir: string, installMissing: boolean) {
  const resolved = (path: string) => sys(path, () => evalSymlinks(path))
  const exe = yield* resolved(process.execPath)
  const args = ["--root", rootDir, "serve", ...(installMissing ? ["--install-missing"] : [])]
  if (compiled()) return { program: lastingPath(exe), arguments: args } satisfies Invocation
  const script = yield* resolved(Bun.main)
  return { program: exe, arguments: [script, ...args] } satisfies Invocation
})

/** A rendered service definition and the manifest recording it. */
export interface Definition {
  readonly metadata: Metadata
  readonly contents: string
  readonly manifest: Manifest
}

/** The definition for inv serving rootDir with token, in this platform's form. */
export const newDefinition = Effect.fnUntraced(function* (rootDir: string, inv: Invocation, token: string) {
  const m = yield* metadataFor(rootDir)
  const variables = yield* variablesForService
  if (m.manager === TASK_MANAGER && !compiled())
    return yield* new ServiceError({ message: "Windows background tasks require the compiled local-base.exe" })
  const problem = m.manager === "systemd-user" ? systemdProblem(rootDir, inv.program) : undefined
  if (problem !== undefined) return yield* new ServiceError({ message: problem })
  const contents =
    m.manager === TASK_MANAGER
      ? JSON.stringify({
          program: inv.program,
          root: rootDir,
          installMissing: inv.arguments.includes("--install-missing"),
          token,
          serviceId: m.serviceId,
          variables
        })
      : m.manager === "launchd"
        ? yield* renderLaunchd(m, inv, rootDir, token, variables)
        : renderSystemd(m, inv, rootDir, token, variables)
  return {
    metadata: m,
    contents,
    manifest: {
      version: 1,
      root: rootDir,
      rootHash: hash(rootDir),
      manager: m.manager,
      serviceId: m.serviceId,
      definitionPath: m.definitionPath,
      definitionFingerprint: fingerprint(contents),
      serviceToken: token,
      invocation: { program: inv.program, arguments: inv.arguments, ...(token !== "" ? { serviceToken: token } : {}) }
    }
  } satisfies Definition
})

const atomicWrite = (path: string, data: string) =>
  Effect.gen(function* () {
    yield* sys(dirname(path), () => fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 }))
    yield* writePrivateChecked(path, data)
  })

/** The manifest file's text; the invocation's token is left out when empty. */
const manifestText = (m: Manifest): string =>
  marshal({
    version: m.version,
    root: m.root,
    rootHash: m.rootHash,
    manager: m.manager,
    serviceId: m.serviceId,
    definitionPath: m.definitionPath,
    definitionFingerprint: m.definitionFingerprint,
    serviceToken: m.serviceToken,
    invocation: {
      program: m.invocation.program,
      arguments: m.invocation.arguments,
      ...(m.invocation.serviceToken !== undefined && m.invocation.serviceToken !== ""
        ? { serviceToken: m.invocation.serviceToken }
        : {})
    }
  })

/**
 * Writes the definition and then the manifest. launchd opens the stderr path itself, so for launchd
 * it is created private first, through nothing planted there.
 */
export const writeDefinition = Effect.fnUntraced(function* (d: Definition, rootDir: string) {
  if (d.metadata.manager === "launchd") {
    const logs = join(rootDir, "logs")
    yield* sys(logs, () => fs.mkdirSync(logs, { recursive: true, mode: 0o700 }))
    const fd = yield* openOwnedRegular(
      join(logs, "service-stderr.log"),
      fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_APPEND
    )
    fs.closeSync(fd)
  }
  yield* atomicWrite(d.metadata.definitionPath, d.contents)
  yield* atomicWrite(manifestPath(rootDir), manifestText(d.manifest))
})

export type WriteError = FileSystemError | UnsafeFileError
