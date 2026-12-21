// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Nobody hands out more than they hold (internal/auth/authority.go, DESIGN §13.6, item 5a). A caller
 * may grant only permissions it has, may act only on a key whose permissions are all its own, and a key
 * may not give anything a longer life than it has itself. `local-base keys` on the host is not bound by
 * this: having the machine is the authority behind everything here. The access-management checks are
 * Guard's (guard.ts).
 */
import { parseRFC3339 } from "../lease/record.ts"
import type { APIKey } from "../store/keys.ts"
import { canonical } from "./auth.ts"
import { AccessError, joinComma } from "./policy.ts"

/** What want asks for that holds lacks, in canonical order. */
export const missing = (holds: ReadonlyArray<string>, want: ReadonlyArray<string>): Array<string> =>
  canonical(want).filter((p) => !holds.includes(p))

export const grantRefused = (lacking: ReadonlyArray<string>) =>
  new AccessError({
    code: "exceeds-caller-permissions",
    message: "You can only grant permissions you hold. You don't hold: " + joinComma(lacking) + "."
  })

/**
 * Refuses acting on a key with permissions the caller lacks. It does not name them: a caller that
 * can't read keys learns nothing about this one.
 */
export const ERR_WIDER_KEY = new AccessError({
  code: "exceeds-caller-permissions",
  message:
    "This API key has permissions you don't hold, so you can't rotate, revoke or change it. Ask someone who holds them, or use `local-base keys` on the host."
})

/** Refuses acting on a person with permissions the caller lacks, without naming them. */
export const ERR_WIDER_USER = new AccessError({
  code: "exceeds-caller-permissions",
  message:
    "This person has permissions you don't hold, so you can't change them. Ask someone who holds them, or use `local-base access` on the host."
})

export const refusedSignIn = (lacking: ReadonlyArray<string>) =>
  new AccessError({
    code: "exceeds-caller-permissions",
    message:
      "Changing how people sign in can decide who holds any role, so it needs every permission a sign-in can grant. You don't hold: " +
      joinComma(lacking) +
      ". Ask someone who holds them, or use `local-base access` on the host."
  })

export const refusedPolicy = (lacking: ReadonlyArray<string>) =>
  new AccessError({
    code: "exceeds-caller-permissions",
    message:
      "You can only change roles and bindings within the permissions you hold. This change also touches: " +
      joinComma(lacking) +
      ". Ask someone who holds them, or use `local-base access` on the host."
  })

/** refusal(missing) when holds lacks any of want. */
export const needs = (
  holds: ReadonlyArray<string>,
  want: ReadonlyArray<string>,
  refusal: (lacking: ReadonlyArray<string>) => AccessError
): AccessError | undefined => {
  const lacking = missing(holds, want)
  return lacking.length > 0 ? refusal(lacking) : undefined
}

const DAY_MS = 24 * 60 * 60 * 1000

/** When a stored expiry falls. One that can't be read counts as no expiry, which a limit refuses. */
const keyExpiry = (stored: string | undefined): number | undefined =>
  stored === undefined ? undefined : parseRFC3339(stored)

/** Who is changing API keys. */
export class KeyCaller {
  constructor(
    readonly holds: ReadonlyArray<string>,
    /**
     * The API key making the change: undefined for a signed-in person or the host, whose authority
     * does not end on a date.
     */
    readonly key: APIKey | undefined = undefined
  ) {}

  /** The calling key's id, or "". */
  keyId(): string {
    return this.key?.id ?? ""
  }

  /** Refuses a life longer than the calling key's own. until undefined: one that never expires. */
  private checkLife(until: number | undefined): AccessError | undefined {
    if (this.key === undefined) return undefined
    const own = keyExpiry(this.key.expiresAt)
    if (own !== undefined && (until === undefined || until > own)) {
      return new AccessError({
        code: "exceeds-caller-expiry",
        message:
          "This API key expires at " +
          (this.key.expiresAt ?? "") +
          ", and a key it creates or changes can't outlast it. Choose an earlier expiry, or use a signed-in session or `local-base keys` on the host."
      })
    }
    return undefined
  }

  private checkTarget(target: APIKey): AccessError | undefined {
    return missing(this.holds, target.scopes).length > 0 ? ERR_WIDER_KEY : undefined
  }

  /** Judges a new key: expiresDays is 0 for one that never expires. */
  checkCreate(scopes: ReadonlyArray<string>, expiresDays: number): AccessError | undefined {
    const lacking = missing(this.holds, scopes)
    if (lacking.length > 0) return grantRefused(lacking)
    return this.checkLife(expiresDays > 0 ? Date.now() + expiresDays * DAY_MS : undefined)
  }

  /** Judges replacing a key's secret: the same as being handed a key with its permissions and expiry. */
  checkRotate(target: APIKey): AccessError | undefined {
    return this.checkTarget(target) ?? this.checkLife(keyExpiry(target.expiresAt))
  }

  /** Judges revoking a key. It gives nothing, so only permissions count. */
  checkRevoke(target: APIKey): AccessError | undefined {
    return this.checkTarget(target)
  }

  /**
   * Judges replacing a key's permissions. Adding to a key that outlasts the caller would give those
   * permissions a longer life; removing from one would not.
   */
  checkSetScopes(target: APIKey, scopes: ReadonlyArray<string>): AccessError | undefined {
    const wider = this.checkTarget(target)
    if (wider !== undefined) return wider
    const lacking = missing(this.holds, scopes)
    if (lacking.length > 0) return grantRefused(lacking)
    if (missing(target.scopes, scopes).length === 0) return undefined
    return this.checkLife(keyExpiry(target.expiresAt))
  }
}
