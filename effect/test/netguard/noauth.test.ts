// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/netguard/noauth_test.go
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { hostIsLoopback, NoAuthRefusal, noAuthHost, noAuthListener } from "../../src/netguard/noauth.ts"

const names: Record<string, Array<string>> = {
  "only-loopback.test": ["127.0.0.1", "::1"],
  "mixed.test": ["127.0.0.1", "192.168.1.9"],
  "lan.test": ["192.168.1.9"],
  "nothing.test": []
}
const lookup = async (host: string) => {
  const ips = names[host]
  if (ips === undefined) throw new Error("no such host")
  return ips
}

test.each([
  ["127.0.0.1", true],
  ["127.1.2.3", true],
  ["::1", true],
  ["[::1]", true],
  ["localhost", true],
  ["LOCALHOST.", true],
  ["only-loopback.test", true],
  ["", false], // binds every interface
  [" ", false],
  ["0.0.0.0", false],
  ["::", false],
  ["[::]", false],
  ["192.168.1.9", false],
  ["10.0.0.1", false],
  ["fe80::1", false],
  ["mixed.test", false], // one reachable address is enough
  ["lan.test", false],
  ["nothing.test", false],
  ["unresolvable.test", false]
] as const)("hostIsLoopback(%p) is %p", async (host, want) => {
  expect(await Effect.runPromise(hostIsLoopback(host, lookup))).toBe(want)
})

test.each([
  [{ address: "127.0.0.1", port: 1 }, true],
  [{ address: "::1", port: 1 }, true],
  [{ address: "0.0.0.0", port: 1 }, false],
  [{ address: "::", port: 1 }, false],
  [{ address: "192.168.1.9", port: 1 }, false],
  ["/tmp/x", false] // not TCP
] as const)("noAuthListener(%p) allows: %p", (addr, ok) => {
  expect(noAuthListener(addr) === undefined).toBe(ok)
})

// Each refusal is a NoAuthRefusal, in the words a person reads.
test("refusals say why", async () => {
  const err = await Effect.runPromise(Effect.flip(noAuthHost("0.0.0.0")))
  expect(err).toBeInstanceOf(NoAuthRefusal)
  expect(err.message).toBe(
    `Refusing --no-auth: the gateway would bind "0.0.0.0", which is not a loopback address, and without authentication anyone who can reach it gets full access. Bind loopback (--host 127.0.0.1), or remove --no-auth and use an API key.`
  )
  // the host is quoted as Go's %q quotes it
  const odd = await Effect.runPromise(Effect.flip(noAuthHost("a\x01b\u2028c", () => Promise.resolve([]))))
  expect(odd.message).toContain('would bind "a\\x01b\\u2028c", which')
  expect(noAuthListener({ address: "192.168.1.9", port: 1 })?.message).toBe(
    "Refusing --no-auth: the gateway bound 192.168.1.9:1, which is not a loopback address."
  )
  expect(noAuthListener({ address: "::", port: 1 })?.message).toContain("bound [::]:1,")
})

// The system resolver: a name that can't resolve (.invalid never does) is not loopback, and
// localhost is.
test("hostIsLoopback resolves for real", async () => {
  expect(await Effect.runPromise(hostIsLoopback("no-such-host.invalid"))).toBe(false)
  expect(await Effect.runPromise(hostIsLoopback("localhost"))).toBe(true)
  const exit = await Effect.runPromiseExit(noAuthHost("no-such-host.invalid"))
  expect(exit._tag).toBe("Failure")
})
