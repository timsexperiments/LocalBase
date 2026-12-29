// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Names from outside (a repository, a catalog, a backup) that become the name of a file here. */

/** What Windows takes for a device, whatever its case and extension. */
const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i

/**
 * Whether a name is that of one file in the directory it is joined to. The rules are Windows' on every
 * platform, so that a model or a backup means the same files everywhere: `\` separates there, `:` names a
 * drive or a stream, and a dot or space at the end is dropped.
 */
export const isPlainName = (name: string): boolean =>
  name !== "" && !/[/\\:\p{Cc}]|[. ]$/u.test(name) && !DEVICE.test(name)

export interface NameRules {
  readonly allows: (name: string) => boolean
  /** The same for names that count as one file. */
  readonly key: (name: string) => string
}

/** For what is about to be added. A disk may take names for one file that differ only in case or accents' encoding. */
export const NEW_NAMES: NameRules = {
  allows: isPlainName,
  key: (name) => name.normalize("NFC").toUpperCase().toLowerCase()
}

/**
 * For what is already here or in a backup, which stays usable under any name that keeps to its folder. On
 * Windows only a plain name does.
 */
export const namesHere = (platform: string = process.platform): NameRules => ({
  allows: platform === "win32" ? isPlainName : (name) => !/^\.{0,2}$|[/\\]/.test(name),
  key: (name) => name
})
export const NAMES_HERE: NameRules = namesHere()

/** The first of the names that the rules don't allow or that is repeated, or undefined. */
export const badName = (names: Iterable<string>, rules: NameRules = NEW_NAMES): string | undefined => {
  const seen = new Set<string>()
  for (const name of names) {
    const key = rules.key(name)
    if (!rules.allows(name) || seen.has(key)) return name
    seen.add(key)
  }
  return undefined
}
