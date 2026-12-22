// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** An OpenID Connect provider and an HTTPS front for the gateway, so people can sign in as they would. */
import { readFileSync } from "node:fs"
import { join } from "node:path"

export interface SignIn {
  /** The provider's certificate, for the gateway to trust. */
  readonly certificate: string
  readonly issuer: string
  /** The gateway's public address. */
  readonly origin: string
  /** Who the provider says is signing in next; undefined makes it refuse. */
  person: string | undefined
  /** Where the front sends requests, once the gateway is up. */
  gateway: string
  readonly stop: () => void
}

const base64url = (value: string | ArrayBuffer) =>
  Buffer.from(typeof value === "string" ? value : new Uint8Array(value)).toString("base64url")

const ALGORITHM = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }

const createCertificate = async (dir: string) => {
  const [cert, key] = [join(dir, "cert.pem"), join(dir, "key.pem")]
  const request = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", key, "-out", cert]
  const names = ["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"]
  const openssl = Bun.spawn(["openssl", ...request, ...names], { stdout: "ignore", stderr: "pipe" })
  if ((await openssl.exited) !== 0) throw new Error(`openssl: ${await new Response(openssl.stderr).text()}`)
  return { path: cert, tls: { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") } }
}

export const startSignIn = async (dir: string, takePort: () => Promise<number>): Promise<SignIn> => {
  const { path, tls } = await createCertificate(dir)
  const keys = await crypto.subtle.generateKey(
    { ...ALGORITHM, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"]
  )
  const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1", use: "sig", alg: "RS256" }
  const sign = async (claims: object) => {
    const body = [{ alg: "RS256", kid: "k1", typ: "JWT" }, claims].map((part) => base64url(JSON.stringify(part)))
    const signature = await crypto.subtle.sign(ALGORITHM, keys.privateKey, new TextEncoder().encode(body.join(".")))
    return [...body, base64url(signature)].join(".")
  }

  const [providerPort, frontPort] = [await takePort(), await takePort()]
  const issuer = `https://localhost:${providerPort}`
  const codes = new Map<string, { readonly person: string; readonly nonce: string; readonly client: string }>()

  const provider = Bun.serve({
    port: providerPort,
    hostname: "127.0.0.1",
    tls,
    routes: {
      "/.well-known/openid-configuration": () =>
        Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"]
        }),
      "/jwks": () => Response.json({ keys: [jwk] }),
      "/authorize": (request) => {
        const asked = new URL(request.url).searchParams
        const back = new URL(asked.get("redirect_uri") ?? "")
        back.searchParams.set("state", asked.get("state") ?? "")
        if (signIn.person === undefined) {
          back.searchParams.set("error", "access_denied")
        } else {
          const code = crypto.randomUUID()
          codes.set(code, {
            person: signIn.person,
            nonce: asked.get("nonce") ?? "",
            client: asked.get("client_id") ?? ""
          })
          back.searchParams.set("code", code)
        }
        return Response.redirect(back.href, 302)
      },
      "/token": async (request) => {
        const code = new URLSearchParams(await request.text()).get("code") ?? ""
        const granted = codes.get(code)
        codes.delete(code)
        if (granted === undefined) return Response.json({ error: "invalid_grant" }, { status: 400 })
        const { person, nonce, client } = granted
        const iat = Math.floor(Date.now() / 1000)
        const email = { email: `${person}@example.com`, email_verified: true }
        const claims = { iss: issuer, aud: client, iat, exp: iat + 600, nonce, sub: `${person}-sub`, ...email }
        return Response.json({ access_token: "unused", token_type: "Bearer", id_token: await sign(claims) })
      }
    }
  })

  const front = Bun.serve({
    port: frontPort,
    hostname: "127.0.0.1",
    tls,
    idleTimeout: 0,
    fetch: async (request) => {
      const { pathname, search } = new URL(request.url)
      const hasBody = request.method !== "GET" && request.method !== "HEAD"
      const answer = await fetch(`${signIn.gateway}${pathname}${search}`, {
        method: request.method,
        headers: request.headers,
        redirect: "manual",
        ...(hasBody ? { body: await request.arrayBuffer() } : {})
      })
      const headers = new Headers(answer.headers)
      headers.delete("content-encoding")
      headers.delete("content-length")
      const isEmpty = answer.status === 204 || answer.status === 304
      return new Response(isEmpty ? null : answer.body, { status: answer.status, headers })
    }
  })

  const signIn: SignIn = {
    certificate: path,
    issuer,
    origin: `https://localhost:${frontPort}`,
    person: undefined,
    gateway: "",
    stop: () => {
      void provider.stop(true)
      void front.stop(true)
    }
  }
  return signIn
}
