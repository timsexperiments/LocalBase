// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which addresses a download may reach, however they're written, resolved, redirected to or proxied. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { Effect } from "effect"
import { HttpClient } from "effect/http"
import type { LookupAddress } from "node:dns"
import * as os from "node:os"
import * as N from "../../src/netguard/netguard.ts"
import { cleanupStack } from "../fixture.ts"

const undo = cleanupStack()
const PROXY_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((name) => [name, name.toLowerCase()])
const setProxies = (values: Record<string, string>) => {
  for (const name of PROXY_VARS) delete process.env[name]
  Object.assign(process.env, values)
}
beforeEach(() => {
  const saved = Object.fromEntries(PROXY_VARS.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])))
  undo.add(() => setProxies(saved as Record<string, string>))
  setProxies({})
})
afterEach(undo.run)

const ADDRESSES: Record<N.Class, ReadonlyArray<string>> = {
  public: [
    ...["8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "192.169.0.1", "100.63.255.255", "100.128.0.1"],
    ...["2606:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808"]
  ],
  private: [
    ...["127.0.0.1", "127.1.2.3", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "::1"],
    ...["fc00::1", "fd12:3456::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "64:ff9b::a00:1"]
  ],
  never: [
    ...["169.254.169.254", "169.254.0.1", "::ffff:169.254.169.254", "64:ff9b::a9fe:a9fe", "fd00:ec2::254", "fe80::1"],
    ...["100.100.100.200", "168.63.129.16", "192.0.0.192", "0.0.0.0", "0.1.2.3", "::", "224.0.0.1", "240.0.0.1"],
    ...["255.255.255.255", "ff02::1", "192.0.2.1", "198.51.100.1", "203.0.113.1", "198.18.0.1", "2001:db8::1"],
    ...[
      "2002:7f00:1::",
      "2001:0:7f00:1::",
      "::127.0.0.1",
      "::10.0.0.1",
      "64:ff9b:1::a00:1",
      "fec0::1",
      "fe80::1%en0",
      "",
      "not an address"
    ]
  ]
}
test.each(Object.entries(ADDRESSES).flatMap(([kind, ips]) => ips.map((ip) => [kind as N.Class, ip] as const)))(
  "%s: %p",
  (kind, ip) => {
    expect(N.classify(ip)).toBe(kind)
  }
)

test("an address of this computer or its network is private, even a public one", () => {
  const entry = { netmask: "", mac: "", internal: false }
  const interfaces = spyOn(os, "networkInterfaces").mockReturnValue({
    en0: [
      { ...entry, family: "IPv4", address: "8.8.4.4", cidr: "8.8.4.4/24" },
      { ...entry, family: "IPv6", address: "2606:4700:1::5", cidr: "2606:4700:1::5/64", scopeid: 0 }
    ]
  })
  undo.add(() => interfaces.mockRestore())
  const classes = ["8.8.4.4", "8.8.4.9", "2606:4700:1::9", "8.8.8.8", "2606:4700:2::9"].map(N.classify)
  expect(classes).toEqual(["private", "private", "private", "public", "public"])
})

describe("a URL", () => {
  test.each([
    ...["127.0.0.1", "127.0.0.1:8080", "127.1", "127.0.1", "0x7f.0.0.1", "0x7f000001", "2130706433", "0177.0.0.1"],
    ...["017700000001", "0", "0.0.0.0", "[::1]", "[::]", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "[64:ff9b::7f00:1]"],
    ...["[0:0:0:0:0:ffff:7f00:1]", "[fe80::1%25en0]", "10.0.0.1", "012.0.0.1", "0xa000001", "167772161", "172.16.0.1"],
    ...["192.168.1.1", "192.168.1.1.", "100.64.0.1", "[fc00::1]", "169.254.169.254", "2852039166", "0xa9fea9fe"],
    ...["[fd00:ec2::254]", "localhost", "LOCALHOST:8080", "localhost.", "foo.localhost", "printer.local"],
    ...["metadata.google.internal", "router.lan", "nas.home.arpa"]
  ])("of this network is refused in any spelling: %s", (host) => {
    expect(N.checkUrl({}, `http://${host}/`)).toBeInstanceOf(N.BlockedError)
    expect(N.checkUrl({}, `https://${host}/latest/meta-data/`)).toBeInstanceOf(N.BlockedError)
  })

  test.each([
    ...["huggingface.co", "example.com:8443", "8.8.8.8", "[2606:4700::1111]"],
    ...["127.0.0.1.example.com", "localhost.example.com", "0x7f.example.com"]
  ])("of anywhere else passes: %s", (host) => {
    expect(N.checkUrl({}, `https://${host}/`)).toBeUndefined()
  })

  test.each<[string, number[] | undefined]>([
    ["0x7f.1", [127, 0, 0, 1]],
    ["0o177.0.0.1", [127, 0, 0, 1]],
    ["0b1111111.0.0.1", [127, 0, 0, 1]],
    ["0x_7f.0.0.1", [127, 0, 0, 1]],
    ["1.2.65535", [1, 2, 255, 255]],
    ["1.2.65536", undefined],
    ["1.2.3.4.5", undefined],
    ["256.0.0.1", undefined],
    ["0x7f.example", undefined]
  ])("a proxy resolves may spell an address as %s", (host, bytes) => {
    expect(N.literal(host)).toEqual(bytes === undefined ? undefined : new Uint8Array(bytes))
  })

  const optIn: N.Policy = { allowPrivate: true }
  const named: N.Policy = { allowHosts: ["mirror.lan", "10.1.1.1"] }
  test.each<[string, N.Policy, string, N.Class | undefined]>([
    ["private addresses are allowed", optIn, "10.0.0.1", undefined],
    ["private addresses are allowed", optIn, "[fc00::1]", undefined],
    ["private addresses are allowed", optIn, "localhost", undefined],
    ["private addresses are allowed", optIn, "nas.lan", undefined],
    ["private addresses are allowed", optIn, "169.254.169.254", "never"],
    ["private addresses are allowed", optIn, "[fd00:ec2::254]", "never"],
    ["private addresses are allowed", optIn, "[fe80::1]", "never"],
    ["private addresses are allowed", optIn, "0.0.0.0", "never"],
    ["it's named", named, "MIRROR.lan:8080", undefined],
    ["it's named", named, "10.1.1.1", undefined],
    ["it's named", named, "other.lan", "private"]
  ])("when %s (%p): %s is refused as %p", (_, policy, host, refusedAs) => {
    expect(N.checkUrl(policy, `http://${host}/`)?.class).toBe(refusedAs)
  })
})

/** A resolver whose every lookup answers with these addresses, whatever the name. */
const answering =
  (...addresses: Array<string>): N.Resolver =>
  async () =>
    addresses.map((address): LookupAddress => ({ address, family: address.includes(":") ? 6 : 4 }))

/** A server on loopback, and the requests that reached it. */
const serve = (handler: (req: Request) => Response = () => new Response("ok")) => {
  const reached: Array<{ url: string; authorization: string | null; cookie: string | null; method: string }> = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const { url, method, headers } = req
      reached.push({ url, method, authorization: headers.get("authorization"), cookie: headers.get("cookie") })
      return handler(req)
    }
  })
  undo.add(() => server.stop(true))
  return { url: `http://127.0.0.1:${server.port}`, port: server.port, reached }
}

const get = async (policy: N.Policy, url: string, init: RequestInit = {}): Promise<Response | Error> => {
  try {
    const res = await N.makeFetch(policy)(url, { signal: AbortSignal.timeout(5000), ...init })
    await res.clone().arrayBuffer()
    return res
  } catch (e) {
    if (e instanceof Error) return e
    throw e
  }
}
const outcome = async (policy: N.Policy, url: string) => {
  const got = await get(policy, url)
  return got instanceof Response ? "reached" : N.isBlocked(got) ? "refused" : String(got)
}

describe("a connection", () => {
  const anywhere = { allowPrivate: true }
  test.each<[string, N.Policy, string, string, number]>([
    ["to an address of this machine", {}, "127.0.0.1", "refused", 0],
    ["to one the person named", { allowHosts: ["127.0.0.1"] }, "127.0.0.1", "reached", 1],
    ["to a public name for it", { resolver: answering("127.0.0.1") }, "models.example.com", "refused", 0],
    ["to such a name in both families", { resolver: answering("127.0.0.1", "::1") }, "a.example.com", "refused", 0],
    ["to such a name by opt-in", { ...anywhere, resolver: answering("127.0.0.1") }, "a.example.com", "reached", 1],
    [
      "to a public name for metadata, opted in",
      { ...anywhere, resolver: answering("169.254.169.254") },
      "a.example.com",
      "refused",
      0
    ],
    [
      "only to the allowed addresses of a name",
      { ...anywhere, resolver: answering("169.254.169.254", "127.0.0.1") },
      "a.example.com",
      "reached",
      1
    ]
  ])("%s", async (_, policy, host, want, reached) => {
    const server = serve()
    expect(await outcome(policy, `http://${host}:${server.port}/`)).toBe(want)
    expect(server.reached.length).toBe(reached)
  })

  test("made by the HTTP client keeps to the policy", async () => {
    const server = serve()
    const text = (policy: N.Policy) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient
          return yield* (yield* client.get(server.url)).text
        }).pipe(
          Effect.provide(N.layer(policy)),
          Effect.catch((err) => Effect.succeed(N.isBlocked(err)))
        )
      )
    expect([await text({}), server.reached.length]).toEqual([true, 0])
    expect(await text({ allowHosts: ["127.0.0.1"] })).toBe("ok")
  })

  test("that's refused says what was asked, without the password", async () => {
    const err = await get({}, "http://user:pw@10.0.0.1/x", { method: "POST" })
    expect(err).toBeInstanceOf(N.UrlError)
    expect((err as Error).message).toBe(
      'Post "http://user:***@10.0.0.1/x": refusing to connect to 10.0.0.1: it is a private or local address'
    )
  })
})

describe("a redirect", () => {
  /** A server reached as localhost, which is named, that redirects to wherever it's told. */
  const redirecting = (to: string, status = 302) =>
    serve(() => new Response(null, { status, headers: { location: to } })).url.replace("127.0.0.1", "localhost")
  const secrets = { authorization: "Bearer PLANTED", cookie: "PLANTED" }

  test("is judged like the first address", async () => {
    const target = serve()
    expect(await outcome({ allowHosts: ["localhost"] }, redirecting(`${target.url}/secret`))).toBe("refused")
    expect(target.reached).toEqual([])
  })

  test("to another host carries no credentials, and to the same one does", async () => {
    const target = serve()
    const policy = { allowHosts: ["localhost", "127.0.0.1"] }
    await get(policy, redirecting(target.url), { headers: secrets })
    await get(policy, redirecting(target.url.replace("127.0.0.1", "localhost")), { headers: secrets })
    expect(target.reached.map(({ authorization, cookie }) => ({ authorization, cookie }))).toEqual([
      { authorization: null, cookie: null },
      secrets
    ])
  })

  test.each([
    [302, "GET"],
    [303, "GET"],
    [307, "POST"]
  ])("of a post by %d is followed as %s", async (status, method) => {
    const target = serve()
    const policy = { allowHosts: ["localhost", "127.0.0.1"] }
    await get(policy, redirecting(target.url, status), { method: "POST", body: "x" })
    expect(target.reached.map((r) => r.method)).toEqual([method])
  })

  test("is followed ten times at most, and not at all when it's to be returned", async () => {
    const policy = { allowHosts: ["127.0.0.1"] }
    const endless = serve((req) =>
      Response.redirect(`${endless.url}/${Number(new URL(req.url).pathname.slice(1)) + 1}`, 302)
    )
    expect(await get(policy, endless.url)).toMatchObject({
      message: `Get "${endless.url}/10": stopped after 10 redirects`,
      cause: expect.any(N.RedirectLimitError)
    })
    expect(await get(policy, endless.url, { redirect: "manual" })).toMatchObject({ status: 302 })
  })
})

describe("a proxy", () => {
  test("may be local, but what is behind it is still judged", async () => {
    const proxy = serve()
    setProxies({ HTTP_PROXY: proxy.url })
    for (const url of ["http://169.254.169.254/latest/meta-data/", "http://10.0.0.1/"])
      expect(await outcome({}, url)).toBe("refused")
    expect(proxy.reached).toEqual([])
    expect(await outcome({}, "http://models.example.com/")).toBe("reached")
    expect(proxy.reached.length).toBe(1)
  })

  test.each(["file:///etc/hosts", "data:text/plain,secret", "blob:nodedata:1", "ftp://models.example.com/m.gguf"])(
    "never leads anywhere but http and https: %s",
    async (elsewhere) => {
      setProxies({ HTTP_PROXY: serve(() => new Response(null, { status: 302, headers: { location: elsewhere } })).url })
      const anywhere = { allowPrivate: true, allowHosts: ["", "models.example.com"] }
      expect(await outcome(anywhere, elsewhere)).toBe("refused")
      expect(await outcome(anywhere, "http://models.example.com/")).toBe("refused")
    }
  )

  test("is taken from the variable of the scheme, and never for this machine", () => {
    setProxies({ HTTPS_PROXY: "proxy.example:3128" })
    const proxyOf = (url: string) => N.proxyFor(new URL(url))?.href
    expect(proxyOf("https://huggingface.co/")).toBe("http://proxy.example:3128/")
    for (const url of ["http://huggingface.co/", "https://localhost/", "https://127.0.0.1/"])
      expect(proxyOf(url)).toBeUndefined()
  })

  test.each([
    ["internal.example,.corp.example", "x.corp.example", true],
    ["example.com", "example.com", true],
    ["example.com", "a.example.com", true],
    ["example.com", "badexample.com", false],
    [".example.com", "example.com", false],
    [".example.com", "a.example.com", true],
    ["*.example.com", "example.com", false],
    ["*.example.com", "a.example.com", true],
    ["example.com:443", "example.com", true],
    ["example.com:8443", "example.com", false],
    ["192.168.0.0/16", "192.168.1.5", true],
    ["192.168.0.0/16", "10.0.0.1", false],
    ["10.0.0.1", "10.0.0.1", true],
    ["10.0.0.1:443", "10.0.0.1", true],
    ["10.0.0.1:80", "10.0.0.1", false],
    ["fd00::/8", "[fd00::5]", true],
    ["[fd00::5]:443", "[fd00::5]", true],
    ["0.0.1", "10.0.0.1", false],
    ["10.0.0.0/8", "ten.example", false],
    ["*", "anything.example", true]
  ])("isn't used with NO_PROXY=%s for %s: %p", (noProxy, host, direct) => {
    setProxies({ HTTPS_PROXY: "proxy.example:3128", NO_PROXY: noProxy })
    expect(N.proxyFor(new URL(`https://${host}/`)) === undefined).toBe(direct)
  })
})
