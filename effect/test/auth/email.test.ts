// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * SMTP delivery to an IP-address host over STARTTLS (Go: tls.Config{ServerName: c.Host} checks the
 * certificate's IP SANs), and the session deadline after STARTTLS (Go: conn.SetDeadline makes the
 * next read fail with an i/o timeout, which categorize reports as "timeout").
 */
import { expect, test } from "bun:test"
import { join } from "node:path"
import { cleanUpAfterAll, tempDir } from "../store/helpers.ts"

cleanUpAfterAll()

const openssl = Bun.which("openssl")

/** A self-signed CA certificate for the IP address, and its key. */
const certFor = (ip: string): { cert: string; key: string } => {
  const dir = tempDir()
  const cert = join(dir, "cert.pem")
  const key = join(dir, "key.pem")
  const r = Bun.spawnSync([
    openssl ?? "openssl",
    "req",
    "-x509",
    "-newkey",
    // Bun cannot decode the explicit EC parameters emitted by macOS LibreSSL.
    "rsa:2048",
    "-nodes",
    "-keyout",
    key,
    "-out",
    cert,
    "-days",
    "2",
    "-subj",
    "/CN=test",
    "-addext",
    `subjectAltName=IP:${ip}`,
    "-addext",
    "basicConstraints=critical,CA:TRUE"
  ])
  if (r.exitCode !== 0) throw new Error("openssl: " + r.stderr.toString())
  return { cert, key }
}

/** Runs smtpChild.ts trusting the certificate; its exit code and printed outcome. */
const deliver = (c: { cert: string; key: string }, mode: "ok" | "stall") => {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "smtpChild.ts"), c.cert, c.key, mode], {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: c.cert }
  })
  return { exit: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString() }
}

test.skipIf(openssl === null)("delivers to an IP-address host whose certificate names that IP", () => {
  const r = deliver(certFor("127.0.0.1"), "ok")
  expect(r.err).not.toContain("Unhandled")
  expect(r.exit).toBe(0)
  expect(JSON.parse(r.out)).toEqual({ ok: true })
})

test.skipIf(openssl === null)("refuses a certificate for another IP address", () => {
  const r = deliver(certFor("127.0.0.2"), "ok")
  expect(r.exit).toBe(0)
  expect(JSON.parse(r.out)).toEqual({ ok: false, error: "DeliveryError", category: "tls" })
})

test.skipIf(openssl === null)("a server that stalls after STARTTLS is a timeout, not a crash", () => {
  const r = deliver(certFor("127.0.0.1"), "stall")
  expect(r.err).not.toContain("Unhandled")
  expect(r.exit).toBe(0)
  expect(JSON.parse(r.out)).toEqual({ ok: false, error: "DeliveryError", category: "timeout" })
})
