// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The HTTP client for talking to a LocalBase gateway on this machine (internal/localhttp): the
 * gateway an owner record names, which may carry the instance token and whose answers say what the
 * root is doing.
 *
 * The client goes to that address and nowhere else:
 * - no proxy: an owner record may name a gateway bound to a LAN address, and a proxy would see the
 *   token and could answer for the gateway. Bun's fetch honours HTTP_PROXY even for loopback, so
 *   requests go through node:http, which never uses one;
 * - no redirect: a 3xx is returned as it came. A gateway never redirects these routes, and a followed
 *   redirect could carry the token elsewhere.
 *
 * Clients to anywhere else (downloads, sign-in providers, the update check) want the proxy and have
 * their own redirect rules, so they don't use this.
 */
import { Effect, Layer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { makeAgents, nodeRequest, requestParts } from "./nodeFetch.ts"

/**
 * The most of a local gateway's answer a caller reads: its admin answers are small, and a larger one
 * is refused rather than read whole.
 */
export const MAX_ANSWER = 1 << 20

/** Shared, so that repeated probes reuse connections instead of each leaving its own idle ones behind. */
const agents = makeAgents()

/**
 * A fetch with no proxy that follows no redirect. timeoutMs is the whole call's limit, reading the
 * body included, as Go's http.Client.Timeout; 0 leaves the limit to the caller's signal.
 */
export const makeFetch = (timeoutMs: number): typeof globalThis.fetch => {
  const local = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const { url, method, headers, body, signal } = await requestParts(input, init)
    const limit = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
    const combined = signal !== undefined && limit !== undefined ? AbortSignal.any([signal, limit]) : (signal ?? limit)
    return nodeRequest({ url, method, headers, body, signal: combined, agents })
  }
  return Object.assign(local, { preconnect: () => {} }) as typeof globalThis.fetch
}

/** {@link makeFetch} as an HttpClient. */
export const client = (timeoutMs: number): Effect.Effect<HttpClient.HttpClient> => {
  const local = makeFetch(timeoutMs)
  return Effect.gen(function* () {
    const base = yield* HttpClient.HttpClient
    return HttpClient.transformResponse(base, (response) =>
      Effect.provideService(response, FetchHttpClient.Fetch, local)
    )
  }).pipe(Effect.provide(FetchHttpClient.layer))
}

/** {@link client} as the HttpClient layer. */
export const layer = (timeoutMs: number): Layer.Layer<HttpClient.HttpClient> =>
  Layer.effect(HttpClient.HttpClient, client(timeoutMs))
