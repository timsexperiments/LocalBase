// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A stored secret, encrypted: `localbase-sealed:v1:<key id>:<nonce and AES-256-GCM ciphertext>`. What the
 * secret belongs to is authenticated with it, so a value moved into another's place doesn't open.
 */
import { createHash } from "node:crypto"

export const PREFIX = "localbase-sealed:"
/** How a value encrypted by this version starts. */
export const SEALED_NOW = PREFIX + "v1:"
const SEALED = /^localbase-sealed:v1:([0-9a-f]{16}):([A-Za-z0-9_-]{38,})$/
const NONCE_BYTES = 12

/** What a secret belongs to: where it is stored, then which one it is. */
export type Context = ReadonlyArray<string>

export interface Key {
  readonly id: string
  readonly crypto: CryptoKey
}

/** Whether a stored value is encrypted, by this version or a later one. It must then never be used as the secret. */
export const isSealed = (value: string): boolean => value.startsWith(PREFIX)

/** A secret for use: "" for one that is still encrypted because its key isn't here. */
export const usable = (value: string): string => (isSealed(value) ? "" : value)

/** The id of the key that a value was encrypted with, if this version can tell. */
export const keyIdOf = (value: string): string | undefined => SEALED.exec(value)?.[1]

export const KEY_BYTES = 32

export const importKey = async (raw: Uint8Array<ArrayBuffer>): Promise<Key> => ({
  id: createHash("sha256").update("localbase secrets key id\0").update(raw).digest("hex").slice(0, 16),
  crypto: await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"])
})

const parameters = (iv: Uint8Array<ArrayBuffer>, context: Context) => ({
  name: "AES-GCM",
  iv,
  additionalData: new TextEncoder().encode(JSON.stringify(["localbase", 1, ...context]))
})

export const seal = async (key: Key, value: string, context: Context): Promise<string> => {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
  const sealed = await crypto.subtle.encrypt(parameters(nonce, context), key.crypto, new TextEncoder().encode(value))
  return `${PREFIX}v1:${key.id}:${Buffer.concat([nonce, new Uint8Array(sealed)]).toString("base64url")}`
}

/** The secret, or undefined if this isn't the key, or the value was changed or belongs elsewhere. */
export const unseal = async (key: Key, value: string, context: Context): Promise<string | undefined> => {
  const [, id, body] = SEALED.exec(value) ?? []
  if (id !== key.id || body === undefined) return undefined
  const bytes = new Uint8Array(Buffer.from(body, "base64url"))
  try {
    const nonce = bytes.slice(0, NONCE_BYTES)
    const opened = await crypto.subtle.decrypt(parameters(nonce, context), key.crypto, bytes.slice(NONCE_BYTES))
    return new TextDecoder().decode(opened)
  } catch {
    return undefined
  }
}
