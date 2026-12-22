// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Orders names for people, with the same collation whatever the machine's locale. */

const root = new Intl.Collator("en")
const base = new Intl.Collator("en", { sensitivity: "base" })

/** A negative, zero or positive number; punctuation counts and lowercase comes first. */
export const compare = (a: string, b: string): number => root.compare(a, b)

/** Like {@link compare}, ignoring case and accents. */
export const fold = (a: string, b: string): number => base.compare(a, b)
