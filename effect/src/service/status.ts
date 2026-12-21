// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the gateway that owns a root says of itself (internal/service/service_status.go): its proven
 * identity, its health and its readiness, all asked on localhttp's client (no proxy, no redirect),
 * and the shapes `status` reports.
 */
import { Effect } from "effect"
import * as localhttp from "../localhttp/localhttp.ts"
import { healthURL, type Owner, ownerState, type OwnerStateName } from "../root/lock.ts"
import type { Root } from "../root/root.ts"

/** The service part of an inspection (TS ServiceStatus). */
export interface Status {
  readonly manager: string
  readonly serviceId: string
  readonly root: string
  readonly definitionPath: string
  readonly definitionInstalled: boolean
  readonly enabled: boolean | null
  readonly state: string
  readonly managerAvailable: boolean
  readonly managerState: string | null
  readonly pid: number | null
  readonly uptimeSeconds: number | null
  readonly restartCount: number | null
  /** Left out when empty. */
  readonly baseUrl?: string
}

/** The gateway readiness part of an inspection. url, detail and health are left out when empty. */
export interface Gateway {
  /** ready | not_ready */
  readonly state: string
  readonly url?: string
  readonly detail?: string
  readonly health?: unknown
}

/** Service status plus gateway readiness. */
export interface Inspection {
  readonly service: Status
  readonly gateway: Gateway
}

/** root.ownerState with the gateway's identity proven or not. */
export interface VerifiedOwner {
  readonly state: OwnerStateName
  readonly owner: Owner | undefined
  readonly detail: string
}

const PROBE_TIMEOUT_MS = 750
const UNPROVEN = "gateway process is present but did not prove its instance identity"

/** Shared, so that repeated probes reuse connections. */
const probe = localhttp.makeFetch(PROBE_TIMEOUT_MS)

const baseOf = (o: Pick<Owner, "host" | "port">) => healthURL(o).replace(/\/health$/, "")

/** A call to the local gateway: the answer's status and parsed JSON body, or undefined if it failed. */
const ask = (url: string, headers: Record<string, string> = {}) =>
  Effect.tryPromise(async (signal) => {
    const res = await probe(url, { headers, signal })
    const text = await res.text()
    let body: unknown
    let parsed = true
    try {
      body = JSON.parse(text)
    } catch {
      parsed = false
    }
    return { status: res.status, body, parsed }
  }).pipe(
    Effect.option,
    Effect.map((o) => (o._tag === "Some" ? o.value : undefined))
  )

/** encoding/json's field match: the exact key, else one equal under case folding. */
const field = (o: unknown, name: string): unknown => {
  if (typeof o !== "object" || o === null || Array.isArray(o)) return undefined
  const rec = o as Record<string, unknown> // a JSON object
  if (Object.hasOwn(rec, name)) return rec[name]
  const k = Object.keys(rec).find((key) => key.toLowerCase() === name.toLowerCase())
  return k === undefined ? undefined : rec[k]
}

const decodable = (body: unknown) => body === null || (typeof body === "object" && !Array.isArray(body))

/**
 * root.ownerState with the gateway's identity proven: "active" only when the process at the recorded
 * address answers with this root's instance id and root hash. A live PID alone can be a reused one,
 * and something else can listen on the port. Anything that sends the instance token or writes
 * through the gateway asks this first.
 */
export const verifiedOwnerState = Effect.fn("service.verifiedOwnerState")(function* (r: Root) {
  const st = ownerState(r)
  if (st.state !== "active" || st.owner === undefined) return st satisfies VerifiedOwner
  const o = st.owner
  let url: string
  try {
    url = new URL(baseOf(o) + "/_localbase/instance").href
  } catch {
    // an address in owner.json that isn't one: not proven
    return { state: "unknown", owner: o, detail: UNPROVEN } satisfies VerifiedOwner
  }
  // The token goes to the recorded address alone: no proxy, no redirect (localhttp).
  const a = yield* ask(url, { "X-Localbase-Instance-Token": o.instanceToken })
  if (
    a === undefined ||
    a.status !== 200 ||
    !a.parsed ||
    !decodable(a.body) ||
    field(a.body, "InstanceID") !== o.instanceId ||
    field(a.body, "RootHash") !== o.rootHash
  ) {
    return { state: "unknown", owner: o, detail: UNPROVEN } satisfies VerifiedOwner
  }
  return { state: "active", owner: o, detail: "" } satisfies VerifiedOwner
})

/** The owner's /health answer, or undefined when it doesn't answer 200 with JSON. */
export const readHealth = (o: Pick<Owner, "host" | "port">): Effect.Effect<unknown> =>
  Effect.map(ask(healthURL(o)), (a) => (a !== undefined && a.status === 200 && a.parsed ? a.body : undefined))

/** Whether the gateway whose health URL is given answers /health/ready with ready. */
export const answersReady = (health: string): Effect.Effect<boolean> =>
  Effect.map(
    ask(health.replace(/\/health$/, "") + "/health/ready"),
    (a) => a !== undefined && a.status === 200 && field(a.body, "Status") === "ready"
  )

/** Whether a /health answer says ok. */
export const healthOK = (h: unknown): boolean => field(h, "Status") === "ok"
