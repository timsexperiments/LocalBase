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

/** The same for names that a disk may take for one file, because they differ only in case or accents' encoding. */
export const sameFileKey = (name: string): string => name.normalize("NFC").toUpperCase().toLowerCase()

/** The first of the names that is not plain or that is repeated, or undefined. */
export const badName = (names: Iterable<string>): string | undefined => {
  const seen = new Set<string>()
  for (const name of names) {
    const key = sameFileKey(name)
    if (!isPlainName(name) || seen.has(key)) return name
    seen.add(key)
  }
  return undefined
}
