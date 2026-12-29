// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A site's robots.txt (RFC 9309): whether it lets this reader have a page. */

interface Rule {
  readonly allow: boolean
  readonly path: string
}

const MAX_RULES = 5000

/** The rules for agent: those of the groups that name it, else those for everyone. */
const rulesFor = (text: string, agent: string): ReadonlyArray<Rule> => {
  const named: Array<Rule> = []
  const everyone: Array<Rule> = []
  let isNamed = false
  let into: ReadonlyArray<Array<Rule>> = []
  // Agents on lines in a row share the rules that follow.
  let inAgents = false
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.replace(/#.*/, "")
    const colon = line.indexOf(":")
    if (colon < 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    if (key === "user-agent") {
      if (!inAgents) into = []
      inAgents = true
      const who = value.toLowerCase()
      if (who === agent) isNamed = true
      const rules = who === agent ? named : who === "*" ? everyone : undefined
      if (rules !== undefined && !into.includes(rules)) into = [...into, rules]
    } else if (key === "allow" || key === "disallow") {
      inAgents = false
      if (value === "") continue
      for (const rules of into) if (rules.length < MAX_RULES) rules.push({ allow: key === "allow", path: value })
    }
  }
  return isNamed ? named : everyone
}

/** Whether a rule's path, with its "*" and a "$" at the end, matches the start of path. */
const matches = (rule: string, path: string): boolean => {
  const toEnd = rule.endsWith("$")
  const parts = (toEnd ? rule.slice(0, -1) : rule).split("*")
  const first = parts[0]!
  if (!path.startsWith(first)) return false
  let at = first.length
  for (const [i, part] of parts.slice(1).entries()) {
    const isLast = i === parts.length - 2
    if (toEnd && isLast) return path.length - part.length >= at && path.endsWith(part)
    const found = path.indexOf(part, at)
    if (found < 0) return false
    at = found + part.length
  }
  return !toEnd || at === path.length
}

/** The longest rule that matches decides, and allowing wins a draw. */
export const allows = (robots: string, agent: string, url: URL): boolean => {
  const path = url.pathname + url.search
  let best: Rule = { allow: true, path: "" }
  for (const rule of rulesFor(robots, agent)) {
    if (rule.path.length < best.path.length || !matches(rule.path, path)) continue
    if (rule.path.length > best.path.length || rule.allow) best = rule
  }
  return best.allow
}
