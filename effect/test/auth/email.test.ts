// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * SMTP delivery to an IP-address host over STARTTLS (Go: tls.Config{ServerName: c.Host} checks the
 * certificate's IP SANs), and the session deadline after STARTTLS (Go: conn.SetDeadline makes the
 * next read fail with an i/o timeout, which categorize reports as "timeout").
 */
import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { cleanUpAfterAll, tempDir } from "../store/helpers.ts"

cleanUpAfterAll()

const openssl = Bun.which("openssl")

// Trust only the test issuer as an extra root. The server presents a separate
// end-entity certificate so the client verifies both the chain and the IP SAN.
const certFor = (ip: string) => {
  const dir = tempDir()
  const ca = join(dir, "ca.pem")
  const cert = join(dir, "cert.pem")
  const key = join(dir, "key.pem")
  const run = (...args: string[]) => {
    const r = Bun.spawnSync([openssl ?? "openssl", ...args], { cwd: dir })
    if (r.exitCode !== 0) throw new Error("openssl: " + r.stderr.toString())
  }
  // Avoid relying on the runner's default openssl.cnf or EC parameter encoding.
  writeFileSync(
    join(dir, "test.cnf"),
    [
      "[req]",
      "distinguished_name=dn",
      "[dn]",
      "[issuer]",
      "basicConstraints=critical,CA:TRUE,pathlen:0",
      "keyUsage=critical,keyCertSign,cRLSign",
      "subjectKeyIdentifier=hash",
      "[server]",
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
      "subjectAltName=IP:" + ip,
      "authorityKeyIdentifier=keyid"
    ].join("\n") + "\n"
  )
  const request = ["req", "-config", "test.cnf", "-newkey", "rsa:2048", "-nodes", "-sha256"]
  run(
    ...request,
    "-x509",
    "-extensions",
    "issuer",
    "-days",
    "2",
    "-subj",
    "/CN=LocalBase Test CA",
    "-keyout",
    "ca.key",
    "-out",
    ca
  )
  run(...request, "-new", "-subj", "/CN=test", "-keyout", key, "-out", "server.csr")
  run(
    "x509",
    "-req",
    "-in",
    "server.csr",
    "-CA",
    ca,
    "-CAkey",
    "ca.key",
    "-set_serial",
    "2",
    "-days",
    "2",
    "-sha256",
    "-extfile",
    "test.cnf",
    "-extensions",
    "server",
    "-out",
    cert
  )
  return { ca, cert, key }
}

const deliver = (c: ReturnType<typeof certFor>, mode: "ok" | "stall") => {
  const r = Bun.spawnSync(
    [process.execPath, "--no-env-file", join(import.meta.dir, "smtpChild.ts"), c.cert, c.key, mode],
    {
      env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: c.ca }
    }
  )
  const err = r.stderr.toString()
  expect(err).not.toContain("Unhandled")
  expect(r.exitCode, err).toBe(0)
  return { outcome: JSON.parse(r.stdout.toString()), diagnostics: err }
}

test.skipIf(openssl === null)("delivers to an IP-address host whose certificate names that IP", () => {
  const r = deliver(certFor("127.0.0.1"), "ok")
  expect(r.outcome, r.diagnostics).toEqual({ ok: true })
})

test.skipIf(openssl === null)("refuses a certificate for another IP address", () => {
  const r = deliver(certFor("127.0.0.2"), "ok")
  expect(r.outcome, r.diagnostics).toEqual({ ok: false, error: "DeliveryError", category: "tls" })
})

test.skipIf(openssl === null)("a server that stalls after STARTTLS is a timeout, not a crash", () => {
  const r = deliver(certFor("127.0.0.1"), "stall")
  expect(r.diagnostics).toContain("Last SMTP stage: TLS command MAIL")
  expect(r.outcome, r.diagnostics).toEqual({ ok: false, error: "DeliveryError", category: "timeout" })
})
