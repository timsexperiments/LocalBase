// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The URL rules browser access checks, judged as Go's url.Parse reads a URL (internal/auth). */
import { parse } from "../obs/goUrl.ts"

/** An exact HTTPS origin: no path, credentials or trailing slash. */
export const validOrigin = (o: string): boolean => {
  const u = parse(o)
  return u !== undefined && u.scheme === "https" && u.host !== "" && !u.hasUser && "https://" + u.host === o
}

/** Whether a value could be an issuer: HTTPS, a host, no credentials, query or fragment. */
export const validIssuer = (v: string): boolean => {
  const u = parse(v)
  return (
    u !== undefined &&
    u.scheme === "https" &&
    u.host !== "" &&
    !u.hasUser &&
    u.rawQuery === "" &&
    u.fragment === "" &&
    !v.includes("?") &&
    !v.includes("#")
  )
}

/** An HTTPS URL with a host and no credentials or fragment (an identity provider's endpoint). */
export const httpsURL = (v: string): boolean => {
  const u = parse(v)
  return u !== undefined && u.scheme === "https" && !u.hasUser && u.fragment === "" && u.host !== ""
}
