// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** An access policy from JSON, read the same way from a request and from a file. */
import { decodeFields, decodeList, str, strings } from "./decode.ts"
import { type Binding, binding, type Policy, type Role } from "./policy.ts"

const decodeRole = (v: unknown): Role => {
  const r = decodeFields(v, { name: "string", description: "string", permissions: "strings" })
  return { name: str(r, "name"), description: str(r, "description"), permissions: strings(r["permissions"]) }
}

const decodeBinding = (v: unknown): Binding => {
  const b = decodeFields(v, {
    kind: "string",
    role: "string",
    issuer: "string",
    subject: "string",
    email: "string",
    domain: "string"
  })
  return binding({
    kind: str(b, "kind"),
    role: str(b, "role"),
    issuer: str(b, "issuer"),
    subject: str(b, "subject"),
    email: str(b, "email"),
    domain: str(b, "domain")
  })
}

/** A policy, with no unknown fields. */
export const decodePolicy = (v: unknown): Policy => {
  const p = decodeFields(v, { roles: "any", bindings: "any", defaultRole: "string" })
  return {
    roles: decodeList(p["roles"], "roles").map(decodeRole),
    bindings: decodeList(p["bindings"], "bindings").map(decodeBinding),
    defaultRole: typeof p["defaultRole"] === "string" ? p["defaultRole"] : undefined
  }
}
