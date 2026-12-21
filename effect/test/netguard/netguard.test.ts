// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/netguard: netguard_test.go, dial_attempts_test.go
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { HttpClient } from "effect/http"
import type { LookupAddress } from "node:dns"
import * as N from "../../src/netguard/netguard.ts"

const PROXY_VARS = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy"
]
const saved: Record<string, string | undefined> = {}
// These tests judge the dial, not a proxy from the environment.
beforeAll(() => {
  for (const n of PROXY_VARS) {
    saved[n] = process.env[n]
    delete process.env[n]
  }
})
afterAll(() => {
  for (const n of PROXY_VARS) {
    if (saved[n] === undefined) delete process.env[n]
    else process.env[n] = saved[n]
  }
})

test.each([
  // public
  ...["8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "192.169.0.1", "100.63.255.255", "100.128.0.1"].map(
    (ip) => [ip, N.Public] as const
  ),
  ...["2606:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808"].map((ip) => [ip, N.Public] as const),
  // private: this machine and its networks
  ...["127.0.0.1", "127.1.2.3", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "::1"].map(
    (ip) => [ip, N.Private] as const
  ),
  ...["fc00::1", "fd12:3456::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "64:ff9b::a00:1"].map(
    (ip) => [ip, N.Private] as const
  ),
  // never: link-local, metadata, not real destinations
  ...[
    "169.254.169.254",
    "169.254.0.1",
    "::ffff:169.254.169.254",
    "64:ff9b::a9fe:a9fe",
    "fd00:ec2::254",
    "fe80::1",
    "100.100.100.200",
    "168.63.129.16",
    "192.0.0.192",
    "0.0.0.0",
    "0.1.2.3",
    "::",
    "224.0.0.1",
    "255.255.255.255",
    "240.0.0.1",
    "ff02::1",
    "192.0.2.1",
    "198.51.100.1",
    "203.0.113.1",
    "198.18.0.1",
    "2001:db8::1",
    "2002:7f00:1::",
    "2001:0:7f00:1::",
    "::127.0.0.1",
    "::10.0.0.1",
    "fe80::1%en0"
  ].map((ip) => [ip, N.Never] as const),
  ["", N.Never],
  ["not an address", N.Never]
])("classify(%p) is %p", (ip, want) => {
  expect(N.classify(ip)).toBe(want)
})

// Every way of writing an address is judged by the address it means.
describe("checkUrl", () => {
  test.each([
    "http://127.0.0.1/",
    "http://127.0.0.1:8080/",
    "http://127.1/",
    "http://127.0.1/",
    "http://0x7f.0.0.1/",
    "http://0x7f000001/",
    "http://2130706433/",
    "http://0177.0.0.1/",
    "http://017700000001/",
    "http://0/",
    "http://0.0.0.0/",
    "http://[::1]/",
    "http://[::]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "http://[0:0:0:0:0:ffff:7f00:1]/",
    "http://[64:ff9b::7f00:1]/",
    "http://[fe80::1%25en0]/",
    "http://10.0.0.1/",
    "http://012.0.0.1/",
    "http://0xa000001/",
    "http://167772161/",
    "http://172.16.0.1/",
    "http://192.168.1.1/",
    "http://192.168.1.1./",
    "http://100.64.0.1/",
    "http://[fc00::1]/",
    "http://169.254.169.254/latest/meta-data/",
    "http://2852039166/",
    "http://0xa9fea9fe/",
    "http://[fd00:ec2::254]/",
    "http://localhost/",
    "http://LOCALHOST:8080/",
    "http://localhost./",
    "http://foo.localhost/",
    "http://printer.local/",
    "http://metadata.google.internal/",
    "http://router.lan/",
    "http://nas.home.arpa/",
    "https://169.254.169.254/"
  ])("refuses %s", (raw) => {
    expect(N.checkUrl({}, raw)).toBeInstanceOf(N.BlockedError)
  })

  // Go also passes https://1.2.3.4.5/; the WHATWG URL parser refuses it outright, so no fetch can
  // reach it here, and checkUrl refuses what doesn't parse.
  test.each([
    "https://huggingface.co/",
    "https://example.com:8443/x",
    "https://8.8.8.8/",
    "http://[2606:4700::1111]/",
    "https://127.0.0.1.example.com/",
    "https://localhost.example.com/",
    "https://0x7f.example.com/"
  ])("passes %s", (raw) => {
    expect(N.checkUrl({}, raw)).toBeUndefined()
  })

  test("the loose forms Go reads that WHATWG URLs never reach", () => {
    expect(N.literal("1.2.3.4.5")).toBeUndefined()
    expect(N.literal("0x7f.1")).toEqual(new Uint8Array([127, 0, 0, 1]))
    expect(N.literal("0o177.0.0.1")).toEqual(new Uint8Array([127, 0, 0, 1]))
    expect(N.literal("0b1111111.0.0.1")).toEqual(new Uint8Array([127, 0, 0, 1]))
    expect(N.literal("0x_7f.0.0.1")).toEqual(new Uint8Array([127, 0, 0, 1]))
    expect(N.literal("0x7f.example")).toBeUndefined()
    expect(N.literal("256.0.0.1")).toBeUndefined()
    expect(N.literal("1.2.65536")).toBeUndefined()
    expect(N.literal("1.2.65535")).toEqual(new Uint8Array([1, 2, 255, 255]))
    expect(N.literal("[fe80::1%en0]")).toBeDefined()
  })
})

// A metadata address stays refused even with the opt-in; a private one does not.
test("opt-in", () => {
  const optIn: N.Policy = { allowPrivate: true }
  for (const raw of [
    "http://10.0.0.1/",
    "http://127.0.0.1/",
    "http://localhost/",
    "http://nas.lan/",
    "http://[fc00::1]/"
  ]) {
    expect(N.checkUrl(optIn, raw)).toBeUndefined()
  }
  for (const raw of [
    "http://169.254.169.254/",
    "http://[fd00:ec2::254]/",
    "http://[fe80::1]/",
    "http://168.63.129.16/",
    "http://0.0.0.0/"
  ]) {
    expect(N.checkUrl(optIn, raw)).toBeDefined()
  }
  const named: N.Policy = { allowHosts: ["mirror.lan", "10.1.1.1"] }
  expect(N.checkUrl(named, "http://MIRROR.lan:8080/")).toBeUndefined()
  expect(N.checkUrl(named, "http://10.1.1.1/")).toBeUndefined()
  expect(N.checkUrl(named, "http://other.lan/")).toBeDefined()
  expect(N.checkUrl({}, "http://10.0.0.1/")?.class).toBe(N.Private)
  expect(N.checkUrl({}, "http://169.254.169.254/")?.class).toBe(N.Never)
  expect(N.checkUrl({}, "http://169.254.169.254/")?.message).toBe(
    "refusing to connect to 169.254.169.254: downloads never use link-local, metadata or reserved addresses"
  )
  expect(N.checkUrl({}, "http://10.0.0.1/")?.message).toBe(
    "refusing to connect to 10.0.0.1: it is a private or local address"
  )
})

/** A resolver whose every lookup answers with these addresses, whatever the name. */
const answering =
  (...addresses: Array<string>): N.Resolver =>
  async () =>
    addresses.map((address): LookupAddress => ({ address, family: address.includes(":") ? 6 : 4 }))

const server = (handler: (req: Request) => Response | Promise<Response>) => {
  let reached = 0
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      reached++
      return handler(req)
    }
  })
  return {
    url: `http://127.0.0.1:${s.port}`,
    port: s.port,
    reached: () => reached,
    reset: () => (reached = 0),
    stop: () => s.stop(true)
  }
}

const get = async (p: N.Policy, url: string) => {
  try {
    const res = await N.makeFetch(p)(url, { signal: AbortSignal.timeout(5000) })
    await res.arrayBuffer()
    return undefined
  } catch (e) {
    return e
  }
}

describe("connect-time check", () => {
  const srv = server(() => new Response("ok"))
  afterAll(() => srv.stop())

  test("an address", async () => {
    srv.reset()
    expect(N.isBlocked(await get({}, srv.url))).toBe(true)
    expect(srv.reached()).toBe(0)
  })

  test("a name that looks public and resolves to loopback", async () => {
    srv.reset()
    const p: N.Policy = { resolver: answering("127.0.0.1") }
    expect(N.isBlocked(await get(p, `http://models.example.com:${srv.port}/`))).toBe(true)
    expect(N.isBlocked(await get(p, `http://models.example.com:${srv.port}/`))).toBe(true)
    expect(srv.reached()).toBe(0)
  })

  test("a name that resolves to a metadata address", async () => {
    const p: N.Policy = { allowPrivate: true, resolver: answering("169.254.169.254") }
    expect(N.isBlocked(await get(p, "http://models.example.com/"))).toBe(true)
  })

  test("the opt-in reaches it", async () => {
    srv.reset()
    const p: N.Policy = { allowPrivate: true, resolver: answering("127.0.0.1") }
    expect(await get(p, `http://models.example.com:${srv.port}/`)).toBeUndefined()
    expect(srv.reached()).toBe(1)
  })

  test("a host the person named reaches it", async () => {
    srv.reset()
    expect(await get({ allowHosts: ["127.0.0.1"] }, srv.url)).toBeUndefined()
    expect(srv.reached()).toBe(1)
  })

  // A name whose addresses in both families are refused is refused, and nothing is reached.
  test("a name refused in both families is refused", async () => {
    srv.reset()
    const p: N.Policy = { resolver: answering("127.0.0.1", "::1") }
    for (let i = 0; i < 20; i++) {
      expect(N.isBlocked(await get(p, `http://models.example.com:${srv.port}/`))).toBe(true)
    }
    expect(srv.reached()).toBe(0)
  })

  test("only the allowed addresses of a name are dialled", async () => {
    srv.reset()
    const p: N.Policy = { allowPrivate: true, resolver: answering("169.254.169.254", "127.0.0.1") }
    expect(await get(p, `http://models.example.com:${srv.port}/`)).toBeUndefined()
    expect(srv.reached()).toBe(1)
  })

  test("the HttpClient layer keeps to the policy", async () => {
    srv.reset()
    const program = Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      return yield* client.get(srv.url).pipe(Effect.flip)
    }).pipe(Effect.provide(N.layer({})))
    expect(N.isBlocked(await Effect.runPromise(program))).toBe(true)
    const allowed = Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      const res = yield* client.get(srv.url)
      return yield* res.text
    }).pipe(Effect.provide(N.layer({ allowHosts: ["127.0.0.1"] })))
    expect(await Effect.runPromise(allowed)).toBe("ok")
    expect(srv.reached()).toBe(1)
  })
})

// A redirect is a new destination, judged like the first one.
test("redirects are judged", async () => {
  const target = server(() => new Response("secret"))
  const first = server(() => Response.redirect(`${target.url}/secret`, 302))
  try {
    // The first server is named as localhost, which the person allowed.
    const firstUrl = first.url.replace("127.0.0.1", "localhost")
    const err = await get({ allowHosts: ["localhost"] }, firstUrl)
    expect(N.isBlocked(err)).toBe(true)
    expect(first.reached()).toBe(1)
    expect(target.reached()).toBe(0)
  } finally {
    target.stop()
    first.stop()
  }
})

test("redirects are followed at most ten times, and manual ones are returned", async () => {
  let s: ReturnType<typeof server> | undefined
  s = server((req) => Response.redirect(`${s?.url}/${Number(new URL(req.url).pathname.slice(1) || 0) + 1}`, 302))
  try {
    const err = await get({ allowHosts: ["127.0.0.1"] }, s.url)
    expect(String(err)).toContain("stopped after 10 redirects")
    const res = await N.makeFetch({ allowHosts: ["127.0.0.1"] })(s.url, { redirect: "manual" })
    expect(res.status).toBe(302)
  } finally {
    s.stop()
  }
})

// Connecting to a configured proxy is allowed, but what is behind it is still judged.
test("a proxy is not the destination", async () => {
  const proxy = server(() => new Response("ok"))
  process.env.HTTP_PROXY = proxy.url
  try {
    const guarded = N.makeFetch({})
    for (const raw of ["http://169.254.169.254/latest/meta-data/", "http://10.0.0.1/"]) {
      const err = await guarded(raw).then(
        () => undefined,
        (e: unknown) => e
      )
      expect(N.isBlocked(err)).toBe(true)
    }
    expect(proxy.reached()).toBe(0)
    const res = await guarded("http://models.example.com/")
    expect(await res.text()).toBe("ok")
    expect(proxy.reached()).toBe(1)
    expect(N.proxyHosts()).toEqual(["127.0.0.1"])
  } finally {
    delete process.env.HTTP_PROXY
    proxy.stop()
  }
})

test("proxyFor follows Go's ProxyFromEnvironment", () => {
  process.env.HTTPS_PROXY = "proxy.example:3128"
  process.env.NO_PROXY = "internal.example,.corp.example"
  try {
    expect(N.proxyFor(new URL("https://huggingface.co/"))?.href).toBe("http://proxy.example:3128/")
    expect(N.proxyFor(new URL("http://huggingface.co/"))).toBeUndefined()
    expect(N.proxyFor(new URL("https://localhost/"))).toBeUndefined()
    expect(N.proxyFor(new URL("https://127.0.0.1/"))).toBeUndefined()
    expect(N.proxyFor(new URL("https://internal.example/"))).toBeUndefined()
    expect(N.proxyFor(new URL("https://a.internal.example/"))).toBeUndefined()
    expect(N.proxyFor(new URL("https://x.corp.example/"))).toBeUndefined()
  } finally {
    delete process.env.HTTPS_PROXY
    delete process.env.NO_PROXY
  }
})

// NO_PROXY as golang.org/x/net/http/httpproxy reads it.
test.each([
  // a name matches itself and below it; ".name" and "*.name" only below it
  ["example.com", "https://example.com/", true],
  ["example.com", "https://a.example.com/", true],
  ["example.com", "https://badexample.com/", false],
  [".example.com", "https://example.com/", false],
  [".example.com", "https://a.example.com/", true],
  ["*.example.com", "https://example.com/", false],
  ["*.example.com", "https://a.example.com/", true],
  // a port narrows an entry
  ["example.com:443", "https://example.com/", true],
  ["example.com:8443", "https://example.com/", false],
  // CIDR and addresses match address hosts
  ["192.168.0.0/16", "https://192.168.1.5/", true],
  ["192.168.0.0/16", "https://10.0.0.1/", false],
  ["10.0.0.1", "https://10.0.0.1/", true],
  ["10.0.0.1:443", "https://10.0.0.1/", true],
  ["10.0.0.1:80", "https://10.0.0.1/", false],
  ["fd00::/8", "https://[fd00::5]/", true],
  ["[fd00::5]:443", "https://[fd00::5]/", true],
  // a name entry never matches an address, and a CIDR never matches a name
  ["0.0.1", "https://10.0.0.1/", false],
  ["10.0.0.0/8", "https://ten.example/", false],
  ["*", "https://anything.example/", true]
] as const)("NO_PROXY=%s for %s: direct %p", (noProxy, url, direct) => {
  process.env.HTTPS_PROXY = "proxy.example:3128"
  process.env.NO_PROXY = noProxy
  try {
    expect(N.proxyFor(new URL(url)) === undefined).toBe(direct)
  } finally {
    delete process.env.HTTPS_PROXY
    delete process.env.NO_PROXY
  }
})

// Go's client returns a *url.Error: the method, the URL, then the reason.
test("a refusal and the redirect limit read as Go's client errors do", async () => {
  const refused = await N.makeFetch({})("http://user:pw@10.0.0.1/x", { method: "POST" }).then(
    () => undefined,
    (e: unknown) => e
  )
  expect(refused).toBeInstanceOf(N.UrlError)
  expect(N.isBlocked(refused)).toBe(true)
  expect(String((refused as Error).message)).toBe(
    'Post "http://user:***@10.0.0.1/x": refusing to connect to 10.0.0.1: it is a private or local address'
  )
  let s: ReturnType<typeof server> | undefined
  s = server((req) => Response.redirect(`${s?.url}/${Number(new URL(req.url).pathname.slice(1) || 0) + 1}`, 302))
  try {
    const err = await get({ allowHosts: ["127.0.0.1"] }, s.url)
    expect(err).toBeInstanceOf(N.UrlError)
    expect((err as N.UrlError).cause).toBeInstanceOf(N.RedirectLimitError)
    expect((err as Error).message).toBe(`Get "${s.url}/10": stopped after 10 redirects`)
  } finally {
    s.stop()
  }
})
