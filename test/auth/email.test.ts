// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** SMTP over STARTTLS to a host given as an IP address, whose certificate must name that address. */
import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { cleanUpAfterAll, tempDir } from "../store/helpers.ts"

cleanUpAfterAll()

const openssl = Bun.which("openssl")

/** A certificate for ip, and the test CA that issued it. */
const certificateFor = (ip: string) => {
  const cwd = tempDir()
  const run = (command: string) => {
    const r = Bun.spawnSync([openssl!, ...command.split(" ")], { cwd })
    if (r.exitCode !== 0) throw new Error("openssl: " + r.stderr.toString())
  }
  writeFileSync(
    join(cwd, "test.cnf"),
    `[req]
distinguished_name=dn
[dn]
[issuer]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
[server]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=IP:${ip}
authorityKeyIdentifier=keyid
`
  )
  const request = "req -config test.cnf -newkey rsa:2048 -nodes -sha256"
  run(`${request} -x509 -extensions issuer -days 2 -subj /CN=LocalBaseTestCA -keyout ca.key -out ca.pem`)
  run(`${request} -new -subj /CN=test -keyout key.pem -out server.csr`)
  run(
    "x509 -req -in server.csr -CA ca.pem -CAkey ca.key -set_serial 2 -days 2 -sha256 -extfile test.cnf -extensions server -out cert.pem"
  )
  return { ca: join(cwd, "ca.pem"), cert: join(cwd, "cert.pem"), key: join(cwd, "key.pem") }
}

test.skipIf(openssl === null).each([
  ["one that names the host is trusted", "127.0.0.1", "ok", { ok: true }],
  ["one for another address is refused", "127.0.0.2", "ok", { ok: false, error: "DeliveryError", category: "tls" }],
  [
    "a server that then stalls times out",
    "127.0.0.1",
    "stall",
    { ok: false, error: "DeliveryError", category: "timeout" }
  ]
])("certificates: %s", (_, ip, mode, want) => {
  const c = certificateFor(ip)
  const child = join(import.meta.dir, "smtpChild.ts")
  const r = Bun.spawnSync([process.execPath, "--no-env-file", child, c.cert, c.key, mode], {
    env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: c.ca }
  })
  const diagnostics = r.stderr.toString()
  expect(r.exitCode, diagnostics).toBe(0)
  expect(diagnostics).not.toContain("Unhandled")
  expect(JSON.parse(r.stdout.toString()), diagnostics).toEqual(want)
})
