// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Runs model-written code only inside an OS sandbox: no network, no reads
 * under user home directories, writes confined to a fresh temporary
 * directory, a cleared environment, a wall-clock limit and capped output.
 * There is deliberately no unsandboxed fallback.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

export interface SandboxResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  readonly ms: number
}

export interface Sandbox {
  readonly kind: string
  run(
    files: Readonly<Record<string, string>>,
    argv: ReadonlyArray<string>,
    options: { readonly timeoutMs: number; readonly env?: Readonly<Record<string, string>> }
  ): Promise<SandboxResult>
}

const OUTPUT_CAP = 64 * 1024

const quote = (path: string): string => JSON.stringify(path)

/** Seatbelt profile for macOS `sandbox-exec`. */
export const seatbeltProfile = (workdir: string, bun: string): string =>
  [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny process-fork)",
    "(deny process-exec)",
    `(allow process-exec (literal ${quote(bun)}))`,
    "(deny file-write*)",
    `(allow file-write* (subpath ${quote(workdir)}) (literal "/dev/null"))`,
    '(deny file-read* (subpath "/Users") (subpath "/Volumes") (subpath "/private/var/root") (subpath "/private/tmp") (subpath "/private/var/folders"))',
    `(allow file-read* (subpath ${quote(workdir)}) (literal ${quote(bun)}))`
  ].join("")

const readCapped = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
  const chunks: Array<Uint8Array> = []
  let size = 0
  for await (const chunk of stream) {
    if (size < OUTPUT_CAP) chunks.push(chunk.subarray(0, OUTPUT_CAP - size))
    size += chunk.length
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks))
  return size > OUTPUT_CAP ? `${text}\n[truncated ${size - OUTPUT_CAP} bytes]` : text
}

const materialize = (files: Readonly<Record<string, string>>): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lb-agent-bench-")))
  for (const [path, contents] of Object.entries(files)) {
    const target = join(dir, path)
    if (!target.startsWith(dir + "/")) throw new Error(`refusing to materialize ${path}`)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, contents)
  }
  return dir
}

const spawnLimited = async (
  cmd: Array<string>,
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number
): Promise<SandboxResult> => {
  const started = performance.now()
  const proc = Bun.spawn(cmd, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    proc.kill("SIGKILL")
  }, timeoutMs)
  try {
    const [stdout, stderr] = await Promise.all([readCapped(proc.stdout), readCapped(proc.stderr)])
    const exitCode = await proc.exited
    return { exitCode: timedOut ? null : exitCode, stdout, stderr, timedOut, ms: performance.now() - started }
  } finally {
    clearTimeout(timer)
  }
}

const baseEnv = (dir: string, extra: Readonly<Record<string, string>> | undefined): Record<string, string> => ({
  PATH: "/usr/bin:/bin",
  HOME: dir,
  TMPDIR: dir,
  NO_COLOR: "1",
  BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  ...extra
})

const bunPath = (): string => realpathSync(process.execPath)

export const darwinSandbox = (): Sandbox => ({
  kind: "sandbox-exec",
  async run(files, argv, options) {
    const dir = materialize(files)
    try {
      const bun = bunPath()
      const cmd = ["/usr/bin/sandbox-exec", "-p", seatbeltProfile(dir, bun), bun, ...argv]
      return await spawnLimited(cmd, dir, baseEnv(dir, options.env), options.timeoutMs)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

/** Bubblewrap on Linux. Not exercised by the offline tests on macOS. */
export const linuxSandbox = (bwrap: string): Sandbox => ({
  kind: "bwrap",
  async run(files, argv, options) {
    const dir = materialize(files)
    try {
      const bun = bunPath()
      // Expose only the runtime and shared libraries. Do not mount system commands or the host Bun directory.
      const ro = ["/lib", "/lib64", "/usr/lib", "/usr/lib64"]
        .filter((p) => existsSync(p))
        .flatMap((p) => ["--ro-bind", p, p])
      const env = Object.entries(baseEnv("/work", options.env)).flatMap(([k, v]) => ["--setenv", k, v])
      const cmd = [
        bwrap,
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        "--clearenv",
        ...env,
        ...ro,
        "--ro-bind",
        bun,
        "/runtime/bun",
        "--bind",
        dir,
        "/work",
        "--chdir",
        "/work",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--remount-ro",
        "/",
        "/runtime/bun",
        ...argv
      ]
      return await spawnLimited(cmd, dir, {}, options.timeoutMs)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

/** Returns an OS sandbox for this host, or undefined. Callers must refuse to run without one. */
export const detectSandbox = (): Sandbox | undefined => {
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) return darwinSandbox()
  if (process.platform === "linux") {
    const bwrap = Bun.which("bwrap")
    if (bwrap) return linuxSandbox(bwrap)
  }
  return undefined
}
