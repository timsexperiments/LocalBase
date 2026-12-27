// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What keeps everyone but the gateway from using a backend. Its loopback port is open to every web
 * page in the user's browser, so each launch has a new secret that its requests must carry.
 */
import { randomBytes } from "node:crypto"

/** Where a running backend answers, and the headers every request to it needs. */
export interface Endpoint {
  readonly baseUrl: string
  readonly headers: Readonly<Record<string, string>>
}

export interface Access {
  /** Gives the backend the secret. */
  readonly env: Readonly<Record<string, string>>
  readonly headers: Readonly<Record<string, string>>
  /** Goes before every request path. */
  readonly basePath: string
}

/** The variable the servers LocalBase builds, and custom ones, read their key from. */
export const BACKEND_KEY_VARIABLE = "LOCALBASE_BACKEND_KEY"

const newSecret = () => randomBytes(32).toString("hex")

/** A bearer key, for a server that reads its key from this variable. */
export const bearerKey = (variable: string): Access => {
  const key = newSecret()
  return { env: { [variable]: key }, headers: { authorization: `Bearer ${key}` }, basePath: "" }
}

/**
 * A bearer key, and a path nobody can guess for a build that doesn't check the key. The path goes on
 * the command line, so it stops web pages but not other accounts on this computer, which can list
 * processes.
 */
export const keyAndSecretPath = (variable: string): Access => ({
  ...bearerKey(variable),
  basePath: `/${newSecret()}`
})
