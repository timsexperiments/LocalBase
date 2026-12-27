// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Splits host:port, removing an IPv6 host's brackets. Undefined when there is no port or the brackets are wrong. */
export const splitHostPort = (hostport: string): { readonly host: string; readonly port: string } | undefined => {
  const i = hostport.lastIndexOf(":")
  if (i < 0) return undefined
  if (hostport.startsWith("[")) {
    const end = hostport.indexOf("]")
    if (end < 0) return undefined
    if (end + 1 === hostport.length || end + 1 !== i) return undefined
    const host = hostport.slice(1, end)
    if (host.includes("[") || host.includes("]")) return undefined
    const port = hostport.slice(i + 1)
    return port.includes("[") || port.includes("]") ? undefined : { host, port }
  }
  const host = hostport.slice(0, i)
  if (host.includes(":") || host.includes("[") || host.includes("]")) return undefined
  const port = hostport.slice(i + 1)
  if (port.includes("[") || port.includes("]")) return undefined
  return { host, port }
}

/** host:port, with an IPv6 host in brackets. */
export const joinHostPort = (host: string, port: string | number): string =>
  host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`

/** Whether a listener can be given this as its host: a name or address, without whitespace. */
export const isHostName = (host: string): boolean =>
  host !== "" && Buffer.byteLength(host) <= 253 && !/[ \t\r\n]/.test(host)
