// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** How a request is named in logs and spans, without raw path segments. */

/** What every visible page polls every few seconds, so it is not traced at all. */
export const UI_POLL_PATH = "/app/strip"

/** Successful probes and page polls are not request-logged. */
export const quietRoute = (label: string, path: string): boolean =>
  label === "/health" || label === "/health/ready" || path === UI_POLL_PATH

const FAMILY_PREFIXES = ["/v1/models/", "/v1/videos/", "/v1/", "/_localbase/", "/app/api/"]

/** A route's label: its pattern, or the family of an unmatched path. */
export const routeLabel = (
  pattern: string,
  path: string
): { readonly label: string; readonly family: string; readonly segments: number } => {
  if (pattern !== "" && pattern !== "/") {
    let p = pattern.replaceAll("...}", "}").trim()
    if (p.endsWith("{$}")) p = p.slice(0, -"{$}".length)
    return { label: p, family: "", segments: 0 }
  }
  const segments = Math.min(16, path.split("/").filter((s) => s !== "").length)
  for (const prefix of FAMILY_PREFIXES) {
    if (path.startsWith(prefix)) return { label: "unmatched-route", family: prefix + "*", segments }
  }
  return { label: "unmatched-route", family: "other", segments }
}
