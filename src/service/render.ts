// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The service definitions (the launchd agent plist and the systemd user unit) and the parsers for
 * what launchctl prints.
 */
import { Effect } from "effect"
import { join } from "node:path"
import { canonicalOrSelf } from "../root/canonical.ts"
import { shellQuote } from "../root/secure.ts"
import { printable } from "../termsafe/termsafe.ts"
import { ServiceError } from "./errors.ts"

/** The service identity of a root. */
export interface Metadata {
  readonly root: string
  /** darwin | linux */
  readonly platform: string
  /** launchd | systemd-user */
  readonly manager: string
  readonly serviceId: string
  readonly unitName: string
  readonly definitionPath: string
}

/** The command line the service runs. */
export interface Invocation {
  readonly program: string
  readonly arguments: ReadonlyArray<string>
  /** Set in a manifest's copy, left out when empty. */
  readonly serviceToken?: string
}

const XML: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }

const xmlEscape = (s: string) => s.replace(/[&<>"']/g, (c) => XML[c] ?? c)

const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))

export const sortedKeys = (m: Readonly<Record<string, string>>): Array<string> => Object.keys(m).sort(byBytes)

/** The agent plist, with the stderr path under the canonical root. */
export const renderLaunchdWith = (
  m: Pick<Metadata, "serviceId">,
  inv: Invocation,
  rootDir: string,
  token: string,
  variables: Readonly<Record<string, string>>,
  stderrRoot: string
): string => {
  const args = [inv.program, ...inv.arguments]
  const stderr = join(stderrRoot, "logs", "service-stderr.log")
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    "<dict>",
    "  <key>Label</key><string>" + xmlEscape(m.serviceId) + "</string>",
    "  <key>Program</key><string>" + xmlEscape(inv.program) + "</string>",
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...args.map((a) => "    <string>" + xmlEscape(a) + "</string>"),
    "  </array>",
    "  <key>WorkingDirectory</key><string>" + xmlEscape(rootDir) + "</string>",
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><true/>",
    "  <key>ExitTimeOut</key><integer>15</integer>",
    "  <key>Umask</key><integer>63</integer>",
    "  <key>ProcessType</key><string>Interactive</string>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>LOCALBASE_SERVICE_ID</key><string>" + xmlEscape(m.serviceId) + "</string>",
    "    <key>LOCALBASE_SERVICE_TOKEN</key><string>" + xmlEscape(token) + "</string>",
    ...sortedKeys(variables).map(
      (k) => "    <key>" + xmlEscape(k) + "</key><string>" + xmlEscape(variables[k] ?? "") + "</string>"
    ),
    "  </dict>",
    "  <key>StandardOutPath</key><string>/dev/null</string>",
    "  <key>StandardErrorPath</key><string>" + xmlEscape(stderr) + "</string>",
    "</dict>",
    "</plist>",
    ""
  ]
  return lines.join("\n")
}

/**
 * The agent plist. The stderr path is under the canonical root, which resolves the nearest existing ancestor (/tmp is /private/tmp).
 */
export const renderLaunchd = (
  m: Pick<Metadata, "serviceId">,
  inv: Invocation,
  rootDir: string,
  token: string,
  variables: Readonly<Record<string, string>>
): Effect.Effect<string> =>
  Effect.map(canonicalOrSelf(rootDir), (stderrRoot) => renderLaunchdWith(m, inv, rootDir, token, variables, stderrRoot))

/** A systemd quoted word: `\`, `"`, tab and `%` escaped, and `$` when the word is expanded. */
export const quoteSystemd = (v: string, expandDollar: boolean): string => {
  let out = '"'
  for (const ch of v) {
    if (ch === "\\") out += "\\\\"
    else if (ch === '"') out += '\\"'
    else if (ch === "\t") out += "\\t"
    else if (ch === "%") out += "%%"
    else if (ch === "$" && expandDollar) out += "$$"
    else out += ch
  }
  return out + '"'
}

/**
 * The WorkingDirectory for a data folder, where systemd reads `%` but no quotes or escapes. It joins a line that
 * ends in `\` to the next, so a `/` follows. systemd 255 and 256 lose a space or tab at the end of the folder's
 * name whatever follows, so the service starts in `service/` inside it, which writeDefinition makes. Only a
 * relative path, in an import over the API or in a person's own backend, is read from the folder it starts in.
 */
export const systemdFolder = (v: string): string =>
  v.replaceAll("%", "%%") + (/[ \t]$/.test(v) ? "/service" : v.endsWith("\\") ? "/" : "")

/** The command that runs the gateway for rootDir without a service. */
export const serveCommand = (rootDir: string): string => `local-base --root ${shellQuote(rootDir)} serve`

/** Why systemd can't run program for rootDir, however the unit is written. It skips a line with a Unicode noncharacter. */
export const systemdProblem = (rootDir: string, program: string): string | undefined => {
  if (/[\r\n]|\p{Noncharacter_Code_Point}/u.test(rootDir))
    return `systemd can't use a data folder with a line break or a Unicode noncharacter in its path: ${printable(rootDir)}. Rename the folder.`
  if (/['"\\\x00-\x1f\x7f]|\p{Noncharacter_Code_Point}/u.test(program))
    return `systemd can't start a program with a quote, backslash, control character or Unicode noncharacter in its path: ${printable(program)}. Move the program, or run LocalBase without a service: ${serveCommand(rootDir)}`
  return undefined
}

/** The systemd user unit. */
export const renderSystemd = (
  m: Pick<Metadata, "serviceId">,
  inv: Invocation,
  rootDir: string,
  token: string,
  variables: Readonly<Record<string, string>>
): string => {
  // systemd expands variables in the arguments, but not in the program's path.
  const exec = [quoteSystemd(inv.program, false), ...inv.arguments.map((a) => quoteSystemd(a, true))]
  const lines = [
    "[Unit]",
    "Description=LocalBase gateway",
    "After=network.target",
    "",
    "[Service]",
    "Type=exec",
    "ExecStart=" + exec.join(" "),
    "WorkingDirectory=" + systemdFolder(rootDir),
    "Restart=on-failure",
    "RestartSec=2s",
    "KillMode=mixed",
    "KillSignal=SIGTERM",
    "TimeoutStopSec=15s",
    "UMask=0077",
    "Environment=" + quoteSystemd("LOCALBASE_SERVICE_ID=" + m.serviceId, false),
    "Environment=" + quoteSystemd("LOCALBASE_SERVICE_TOKEN=" + token, false),
    ...sortedKeys(variables).map((k) => "Environment=" + quoteSystemd(k + "=" + (variables[k] ?? ""), false)),
    "StandardOutput=journal",
    "StandardError=journal",
    "",
    "[Install]",
    "WantedBy=default.target",
    ""
  ]
  return lines.join("\n")
}

/** The launchd GUI domain of this user. */
export const domain = (): string => "gui/" + String(process.getuid?.() ?? 0)

/** The launchd service target of m. */
export const target = (m: Pick<Metadata, "serviceId">): string => domain() + "/" + m.serviceId

const LAUNCHD_FIELD = /^([^=]+?)\s*=\s*(.*?)\s*$/

const count = (s: string, ch: string) => s.split(ch).length - 1

/** Decimal digits with an optional sign. */
const atoi = (s: string): number | undefined => (/^[+-]?[0-9]+$/.test(s) ? Number(s) : undefined)

/** What launchctl print says of a service: its top-level state, pid and last exit code. */
export interface LaunchctlState {
  readonly state: string
  readonly pid: number
  readonly lastExit: number | undefined
}

/** Reads the top-level state, pid and last exit code of launchctl print's output. */
export const parseLaunchctl = (out: string): LaunchctlState | ServiceError => {
  let depth = 0
  const fields = new Map<string, string>()
  for (const line of out.split("\n")) {
    const t = line.trim()
    if (depth === 1) {
      const m = LAUNCHD_FIELD.exec(t)
      if (m !== null && !(m[2] ?? "").endsWith("{")) {
        const k = (m[1] ?? "").trim()
        if (k === "state" || k === "pid" || k === "last exit code") {
          if (fields.has(k)) return new ServiceError({ message: `launchctl returned duplicate top-level ${k}.` })
          fields.set(k, m[2] ?? "")
        }
      }
    }
    depth += count(line, "{") - count(line, "}")
    if (depth < 0) return new ServiceError({ message: "launchctl returned malformed service state." })
  }
  if (depth !== 0 || (fields.get("state") ?? "") === "") {
    return new ServiceError({ message: "launchctl returned malformed service state." })
  }
  const exit = fields.get("last exit code")
  return {
    state: fields.get("state") ?? "",
    pid: atoi(fields.get("pid") ?? "") ?? 0,
    lastExit: exit !== undefined && exit !== "(never exited)" ? atoi(exit) : undefined
  }
}

/** Whether launchctl print-disabled lists id as enabled (true), disabled (false), or not at all. */
export const parseLaunchdEnabled = (out: string, id: string): boolean | undefined => {
  for (const line of out.split("\n")) {
    const at = line.indexOf("=>")
    if (at < 0) continue
    const label = line
      .slice(0, at)
      .trim()
      .replace(/^"+|"+$/g, "")
    if (label !== id) continue
    let value = line.slice(at + 2).trim()
    if (value.endsWith(";")) value = value.slice(0, -1)
    if (value === "enabled") return true
    if (value === "disabled") return false
  }
  return undefined
}
