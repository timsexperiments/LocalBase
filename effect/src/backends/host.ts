// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The device detection rates against (internal/backends/host.go): its platform, accelerators, and
 * each backend's install state; and the per-device id manual choices are kept under.
 */
import { Config, Duration, Effect, Option } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { nvidiaProgram } from "../windows/nvidia.ts"
import { hostname } from "node:os"
import * as J from "../models/json.ts"
import { output, spawner } from "../memory/process.ts"
import { trimWhitespace } from "../obs/otlpconfig.ts"
import type { Definition, Registry } from "./definition.ts"

/** Install states of a backend on this device. */
export const INSTALLED = "installed" // the executable is present
export const INSTALLABLE = "installable" // a pinned managed package exists; LocalBase installs it on first use
export const MISSING = "missing" // nothing to run, and no managed package

/** What detection knows about this device. */
export interface Host {
  readonly os: string
  readonly arch: string
  readonly accelerators: ReadonlyArray<string>
  /** A backend id -> INSTALLED, INSTALLABLE or MISSING. */
  readonly install: Readonly<Record<string, string>>
  /**
   * Built-in backends with no managed package for this platform (nothing LocalBase could install).
   */
  readonly unpackaged: Readonly<Record<string, boolean>>
  /**
   * Built-in backends whose runtime LocalBase manages but has no pinned package for on this device,
   * installed or not: never picked automatically here (CrispASR is automatic only where pinned).
   */
  readonly unpinned: Readonly<Record<string, boolean>>
}

const NO_FLAGS: Readonly<Record<string, boolean>> = J.NIL_MAP

/** A host with Go's zero values for every field not given. */
export const host = (h: Partial<Host> = {}): Host => ({
  os: "",
  arch: "",
  accelerators: J.NIL,
  install: J.NIL_MAP,
  unpackaged: NO_FLAGS,
  unpinned: NO_FLAGS,
  ...h
})

/** encoding/json of a Host. */
export const hostCodec: J.Codec<Host> = J.struct<Host>("Host", "backends.Host", {
  os: J.field(J.string),
  arch: J.field(J.string),
  accelerators: J.field(J.slice(J.string)),
  install: J.field(J.stringMap(J.string)),
  unpackaged: J.field(J.stringMap(J.bool), true),
  unpinned: J.field(J.stringMap(J.bool), true)
})

/** Whether the host has an accelerator. */
export const has = (h: Host, acc: string): boolean => h.accelerators.includes(acc)

/** A record lookup that sees own keys only. */
export const lookup = <A>(m: Readonly<Record<string, A>>, k: string): A | undefined =>
  Object.prototype.hasOwnProperty.call(m, k) ? m[k] : undefined

/** The install state of a backend: "" when the host does not know it (Go's map zero value). */
export const installOf = (h: Host, id: string): string => lookup(h.install, id) ?? ""

/** The install state in words, for lists and selectors. */
export const installLabel = (h: Host, id: string): string => {
  switch (installOf(h, id)) {
    case INSTALLED:
      return "installed"
    case INSTALLABLE:
      return "installs on first use"
  }
  if (lookup(h.unpackaged, id) === true) return "not installed (no managed package yet)"
  return "not installed"
}

/** The commands and files the probes read, and the platform they think they run on (tests). */
export interface ProbeOptions {
  /** A program's stdout when it exits 0, else undefined (Go: an error). */
  readonly run?: (name: string, args: ReadonlyArray<string>) => Effect.Effect<string | undefined>
  readonly exists?: (path: string) => boolean
  /** A directory's entries, or [] (Glob of <dir>/*.json reads it). */
  readonly readDir?: (path: string) => ReadonlyArray<string>
  readonly readFile?: (path: string) => string | undefined
  /** Go's GOOS and GOARCH. */
  readonly goos?: string
  readonly goarch?: string
}

/** Go's runtime.GOOS of this process. */
export const goos = (): string => process.platform

/** Go's runtime.GOARCH of this process. */
export const goarchOf = (arch: string): string => (arch === "x64" ? "amd64" : arch === "ia32" ? "386" : arch)

const runCommand =
  (sp: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  (name: string, args: ReadonlyArray<string>): Effect.Effect<string | undefined> =>
    output(sp, name, args).pipe(
      Effect.timeoutOption(Duration.seconds(3)),
      Effect.map((o) => Option.getOrUndefined(o))
    )

const existsDefault = (p: string): boolean => {
  try {
    fs.statSync(p)
    return true
  } catch {
    return false
  }
}

const readDirDefault = (p: string): ReadonlyArray<string> => {
  try {
    return fs.readdirSync(p)
  } catch {
    return []
  }
}

const readFileDefault = (p: string): string | undefined => {
  try {
    return fs.readFileSync(p, "utf8")
  } catch {
    return undefined
  }
}

/**
 * Finds GPUs without loading any GPU library: Metal on Apple Silicon, CUDA when nvidia-smi lists a
 * GPU, Vulkan when a loader and an ICD are installed. CPU is always present. nvidia-smi gets 3
 * seconds.
 */
export const probeAccelerators = Effect.fn("backends.probeAccelerators")(function* (o: ProbeOptions = {}) {
  const run = o.run ?? runCommand(yield* spawner)
  const exists = o.exists ?? existsDefault
  const readDir = o.readDir ?? readDirDefault
  const accs: Array<string> = []
  switch (o.goos ?? goos()) {
    case "darwin":
      if ((o.goarch ?? goarchOf(process.arch)) === "arm64") accs.push("metal")
      break
    case "win32": {
      const driver = yield* run(nvidiaProgram(), ["--query-gpu=driver_version", "--format=csv,noheader,nounits"])
      if (Number.parseFloat(driver ?? "") >= 551.61) accs.push("cuda")
      break
    }
    case "linux": {
      const out = yield* run("nvidia-smi", ["-L"])
      if (out !== undefined && out.includes("GPU ")) accs.push("cuda")
      const loader = [
        "/usr/lib/x86_64-linux-gnu/libvulkan.so.1",
        "/usr/lib64/libvulkan.so.1",
        "/usr/lib/libvulkan.so.1",
        "/usr/lib/aarch64-linux-gnu/libvulkan.so.1"
      ].some(exists)
      const icd = ["/usr/share/vulkan/icd.d", "/etc/vulkan/icd.d"].some((d) =>
        readDir(d).some((n) => n.endsWith(".json"))
      )
      if (loader && icd) accs.push("vulkan")
      break
    }
  }
  accs.push("cpu")
  return accs
})

/** The manifest architecture name of a GOARCH ("" for one LocalBase has no build for). */
export const manifestArch = (goarch: string): string => (goarch === "amd64" ? "x64" : goarch === "arm64" ? "arm64" : "")

/** Go's GoArch: the manifest architecture name of this build. */
export const goArch = (): string => manifestArch(goarchOf(process.arch))

/**
 * Describes this device. install reports each backend's install state (the caller knows where
 * runtimes live); packaged whether LocalBase has a pinned package of a backend for this device.
 */
export const newHost = (
  accelerators: ReadonlyArray<string>,
  reg: Registry,
  install: (d: Definition) => string,
  packaged: ((d: Definition) => boolean) | undefined,
  platform: { readonly os: string; readonly arch: string } = { os: goos(), arch: goArch() }
): Host => {
  const states: Record<string, string> = {}
  const unpackaged: Record<string, boolean> = {}
  const unpinned: Record<string, boolean> = {}
  for (const d of reg.all()) {
    states[d.id] = install(d)
    const custom = d.launch !== undefined
    if (
      d.builtIn &&
      !custom &&
      d.runtime !== undefined &&
      d.runtime.managed &&
      packaged !== undefined &&
      !packaged(d)
    ) {
      unpinned[d.id] = true
    }
    if (d.builtIn && !custom && states[d.id] === MISSING && packaged !== undefined && !packaged(d)) {
      unpackaged[d.id] = true
    }
  }
  return { os: platform.os, arch: platform.arch, accelerators, install: states, unpackaged, unpinned }
}

/**
 * Identifies this machine for per-device choices: a hash of the platform UUID (IOPlatformUUID,
 * /etc/machine-id), never the raw value, so a root copied to another machine starts in automatic
 * mode there. LOCALBASE_DEVICE_ID overrides it (tests, and machines without an id).
 */
export const deviceId = Effect.fn("backends.deviceId")(function* (o: ProbeOptions = {}) {
  const override = yield* Config.String("LOCALBASE_DEVICE_ID").pipe(Config.withDefault(""))
  if (override !== "") return override
  const readFile = o.readFile ?? readFileDefault
  let raw = ""
  switch (o.goos ?? goos()) {
    case "darwin": {
      const run = o.run ?? runCommand(yield* spawner)
      const out = (yield* run("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"])) ?? ""
      for (const line of out.split("\n")) {
        if (!line.includes('"IOPlatformUUID"')) continue
        const i = line.lastIndexOf("=")
        if (i >= 0) raw = trimQuotes(trimWhitespace(line.slice(i + 1)))
      }
      break
    }
    case "linux":
      for (const p of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
        const b = readFile(p)
        if (b !== undefined && trimWhitespace(b) !== "") {
          raw = trimWhitespace(b)
          break
        }
      }
      break
  }
  if (raw === "") raw = "hostname:" + hostname()
  return createHash("sha256")
    .update("localbase-device:" + raw)
    .digest()
    .subarray(0, 16)
    .toString("hex")
})

/** strings.Trim(s, `"`). */
const trimQuotes = (s: string): string => s.replace(/^"+/, "").replace(/"+$/, "")
