// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The shared libraries the packaged Linux runtimes expect from the system. */
import * as fs from "node:fs"
import { LaunchError } from "./errors.ts"

const PACKAGES: Readonly<Record<string, { readonly deb: string; readonly rpm: string }>> = {
  "libgomp.so.1": { deb: "libgomp1", rpm: "libgomp" },
  "libvulkan.so.1": { deb: "libvulkan1", rpm: "vulkan-loader" }
}

const installHint = (library: string): string => {
  const known = PACKAGES[library]
  return known === undefined
    ? "Install the package that provides it, then try again."
    : `Install it, then try again: sudo apt install ${known.deb} (Debian, Ubuntu) or sudo dnf install ${known.rpm} (Fedora).`
}

/** Why the dynamic loader refused a program, from what it printed; undefined when it printed no refusal. */
export const loaderRefusal = (name: string, output: string): LaunchError | undefined => {
  const refused = (message: string) => new LaunchError({ code: "backend_unavailable", message })
  const newer = /version `(GLIBC(?:XX)?)_([\d.]+)' not found/.exec(output)
  if (newer !== null) {
    const library = newer[1] === "GLIBC" ? "glibc" : "libstdc++"
    return refused(
      `${name} can't run on this version of Linux: it needs a newer ${library} (${newer[1]}_${newer[2]}). Use a newer release of your distribution.`
    )
  }
  const missing = /error while loading shared libraries: ([^\s:]+): cannot open shared object file/.exec(output)?.[1]
  return missing === undefined
    ? undefined
    : refused(`${name} can't start because this computer has no ${missing}. ${installHint(missing)}`)
}

/** What to install before any packaged runtime can start, one line for each library. */
export const missingLibraryLines = (loaderCache = "/etc/ld.so.cache"): ReadonlyArray<string> => {
  let cache: string
  try {
    cache = fs.readFileSync(loaderCache, "latin1")
  } catch {
    return []
  }
  const every = "libgomp.so.1"
  return cache.includes(every)
    ? []
    : [`${every} is missing, so chat, transcription and images can't run. ${installHint(every)}`]
}
