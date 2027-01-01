// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** How a request is named in logs and spans, without raw path segments. */

/** What every visible page polls every few seconds. */
const UI_POLL_PATH = "/app/strip"

const UNTRACED_LABELS = ["/health", "/health/ready", "/metrics", "/_localbase/instance"]

/** What a page or a client asks again and again while a job runs, or a page loads with. */
const POLLS =
  /^\/(?:app\/(?:strip|assets\/.+|welcome\/progress|studio\/tile\/[^/]+|models\/import\/jobs\/[^/]+|lab\/(?:runs|speech|video)\/[^/]+)|_localbase\/(?:(?:runs|research)\/[^/]+|model-imports))$/

/** Whether a request is a probe, a poll or a file of a page, which would bury the traces of real work. */
export const isPoll = (method: string, label: string, path: string, fromPage: boolean): boolean =>
  (method === "GET" || method === "HEAD") &&
  (UNTRACED_LABELS.includes(label) || POLLS.test(path) || (fromPage && path === "/app/models/running"))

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
