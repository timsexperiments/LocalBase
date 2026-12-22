// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The pinned Chrome and axe-core, and how Chrome is started. */
import { createHash } from "node:crypto"
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import pins from "./pins.json"
import { type Processes, waitUntilServing } from "./processes.ts"

export interface Pin {
  readonly url: string
  readonly sha256: string
}

export interface Chrome {
  readonly executable: string
  /** Undefined for a Chrome named by LOCALBASE_E2E_CHROME, whose version floats. */
  readonly pin?: Pin & { readonly version: string }
}

const sha256 = async (path: string) => {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest("hex")
}

const cacheDir = () =>
  process.env.LOCALBASE_E2E_CACHE ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "localbase-e2e")

/** The path of a pinned archive, downloaded when the cache lacks it. Its checksum is checked on every run. */
export const verifiedArchive = async (pin: Pin, cache = cacheDir()) => {
  const path = join(cache, `${pin.sha256}-${pin.url.slice(pin.url.lastIndexOf("/") + 1)}`)
  if (!existsSync(path)) {
    mkdirSync(cache, { recursive: true })
    const partial = `${path}.${process.pid}`
    try {
      console.error(`e2e: fetching ${pin.url}`)
      const answer = await fetch(pin.url, { signal: AbortSignal.timeout(900_000) })
      if (!answer.ok) throw new Error(`fetching ${pin.url}: ${answer.status}`)
      await Bun.write(partial, answer)
      if ((await sha256(partial)) !== pin.sha256) throw new Error(`${pin.url} does not match its pinned checksum`)
      renameSync(partial, path)
    } finally {
      rmSync(partial, { force: true })
    }
  }
  const found = await sha256(path)
  if (found !== pin.sha256) throw new Error(`${path} has checksum ${found}, not the pinned ${pin.sha256}; remove it`)
  return path
}

const unpack = async (...command: Array<string>) => {
  const child = Bun.spawn(command, { stdout: "ignore", stderr: "pipe" })
  const said = await new Response(child.stderr).text()
  if ((await child.exited) !== 0) throw new Error(`${command.join(" ")}: ${said}`)
}

/**
 * Unpacks the pinned Chrome into dir. Every run unpacks its own copy from the verified archive, so a
 * changed or half-written file elsewhere can never run.
 */
export const pinnedChrome = async (dir: string): Promise<Chrome> => {
  const chosen = process.env.LOCALBASE_E2E_CHROME
  if (chosen) return { executable: chosen }
  const platform = `${process.platform}-${process.arch}`
  if (platform !== "darwin-arm64" && platform !== "linux-x64") {
    throw new Error(`no Chrome is pinned for ${platform}; set LOCALBASE_E2E_CHROME`)
  }
  const pin = pins.chrome[platform]
  await unpack("unzip", "-q", await verifiedArchive(pin), "-d", dir)
  return { executable: join(dir, pin.executable), pin: { ...pin, version: pins.chrome.version } }
}

/** The pinned axe-core's source, unpacked into dir. */
export const axeSource = async (dir: string) => {
  mkdirSync(dir)
  await unpack("tar", "-xzf", await verifiedArchive(pins["axe-core"]), "-C", dir, "package/axe.min.js")
  return Bun.file(join(dir, "package/axe.min.js")).text()
}

/**
 * The first two flags keep Chrome away from the macOS Keychain, which would otherwise prompt whoever
 * is at the machine and stall navigation. The fake media flags give dictation a microphone.
 */
const chromeFlags = (port: number, profile: string) => [
  "--use-mock-keychain",
  "--password-store=basic",
  "--headless=new",
  "--remote-debugging-address=127.0.0.1",
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
  "--disable-sync",
  "--disable-extensions",
  "--metrics-recording-only",
  "--mute-audio",
  "--use-fake-ui-for-media-stream",
  "--use-fake-device-for-media-stream"
]

/** Starts Chrome with an empty profile in dir and returns its DevTools address. */
export const startChrome = async (
  processes: Processes,
  chrome: Chrome,
  dir: string,
  port: number,
  moreFlags: ReadonlyArray<string> = []
) => {
  const profile = join(dir, "chrome-profile")
  mkdirSync(profile, { recursive: true, mode: 0o700 })
  const logPath = join(dir, "chrome.log")
  const args = [...chromeFlags(port, profile), ...moreFlags, "about:blank"]
  const child = await processes.start(chrome.executable, args, { logPath })
  const devTools = `http://127.0.0.1:${port}`
  await waitUntilServing(`${devTools}/json/version`, child, logPath)
  return devTools
}
