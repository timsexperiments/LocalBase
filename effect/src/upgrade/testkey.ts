// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The test signing key (internal/upgrade/testkey_on.go, testkey_off.go, DESIGN §33.5). Go compiles a
 * test key in only with the localbase_testkey build tag and `-X .../upgrade.testKey=id:base64`. A Bun
 * build stands in for the tag with `bun build --define LOCALBASE_TEST_KEY='"id:base64"'` (or `'""'`
 * for a tagged build with no key). A release build defines nothing, so it trusts the release keys
 * alone: an undefined name cannot add one.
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
