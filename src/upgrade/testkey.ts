// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A build made with `--define LOCALBASE_TEST_KEY='"id:base64"'` (or `'""'` for one with no key)
 * trusts that test key too. A release build defines nothing, so it trusts the release keys alone.
 */
import type { Key } from "./upgrade.ts"

// Replaced by `bun build --define`; absent otherwise.
declare const LOCALBASE_TEST_KEY: string | undefined

/** The defined test key text, or undefined for a build without one. */
const defined = (): string | undefined => (typeof LOCALBASE_TEST_KEY === "string" ? LOCALBASE_TEST_KEY : undefined)

/** The keys this build trusts beyond the release keys: the test key, when one was defined. */
export const extraKeysOf = (testKey: string | undefined): Array<Key> => {
  if (testKey === undefined) return []
  const i = testKey.indexOf(":")
  return i < 0 ? [] : [{ id: testKey.slice(0, i), public: testKey.slice(i + 1) }]
}

/** {@link extraKeysOf} for this build. */
export const extraKeys = (): Array<Key> => extraKeysOf(defined())

/** Whether this build is defined to trust a test signing key. A release never is. */
export const builtWithTestKey = (): boolean => defined() !== undefined
