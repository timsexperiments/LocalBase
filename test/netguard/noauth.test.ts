// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** A gateway without authentication only ever listens on this machine. */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { hostIsLoopback, noAuthHost, noAuthListener } from "../../src/netguard/noauth.ts"

const NAMES: Record<string, Array<string>> = {
  "only-loopback.test": ["127.0.0.1", "::1"],
  "mixed.test": ["127.0.0.1", "192.168.1.9"],
  "lan.test": ["192.168.1.9"],
  "nothing.test": []
}
const lookup = (host: string) => Promise.resolve(NAMES[host] ?? Promise.reject(new Error("no such host")))

test.each([
  ...["127.0.0.1", "127.1.2.3", "::1", "[::1]", "localhost", "LOCALHOST.", "only-loopback.test"].map(
    (host) => [host, true] as const
  ),
  ...["", " ", "0.0.0.0", "::", "[::]", "192.168.1.9", "10.0.0.1", "fe80::1"].map((host) => [host, false] as const),
  ...["mixed.test", "lan.test", "nothing.test", "unresolvable.test"].map((host) => [host, false] as const)
])("the host %p is loopback: %p", async (host, want) => {
  expect(await Effect.runPromise(hostIsLoopback(host, lookup))).toBe(want)
})

test("the system is asked for a name, and a name nobody knows isn't loopback", async () => {
  const known = (host: string) => Effect.runPromise(hostIsLoopback(host))
  expect([await known("localhost"), await known("no-such-host.invalid")]).toEqual([true, false])
})

const refused = (bound: string) => `Refusing --no-auth: the gateway bound ${bound}, which is not a loopback address.`
test.each([
  [{ address: "127.0.0.1", port: 1 }, undefined],
  [{ address: "::1", port: 1 }, undefined],
  [{ address: "0.0.0.0", port: 1 }, refused("0.0.0.0:1")],
  [{ address: "::", port: 1 }, refused("[::]:1")],
  [{ address: "192.168.1.9", port: 1 }, refused("192.168.1.9:1")],
  ["/tmp/x", refused("/tmp/x")]
])("a listener that bound %p is told %p", (bound, want) => {
  expect(noAuthListener(bound)?.message).toBe(want)
})

test("a host that's refused is named, escaped, with what to do instead", async () => {
  const err = await Effect.runPromise(Effect.flip(noAuthHost("a\x01b\u2028c", () => Promise.resolve([]))))
  expect(err.message).toBe(
    `Refusing --no-auth: the gateway would bind "a\\x01b\\u2028c", which is not a loopback address, and without authentication anyone who can reach it gets full access. Bind loopback (--host 127.0.0.1), or remove --no-auth and use an API key.`
  )
})
