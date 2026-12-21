// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The optional daily update check (internal/upgrade/check.go, DESIGN §33.1). Off by default. GitHub
 * allows 60 unauthenticated requests an hour per IP address, shared with everything behind it, so
 * this makes at most one attempt in 24 hours, success or failure, kept across restarts. It sends the
 * stored ETag, so an unchanged answer costs nothing against that limit. A failure is quiet and
 * blocks nothing.
 */
import { Duration, Effect, type Scope } from "effect"
import * as J from "../models/gojson.ts"
import { compare, latest, type Source } from "./upgrade.ts"

export const CHECK_KEY = "update.check"
export const LATEST_KEY = "update.latest"
export const URL_KEY = "update.url"
export const ETAG_KEY = "update.etag"
export const CHECKED_AT_KEY = "update.checked-at"

const CHECK_EVERY_MS = 24 * 60 * 60 * 1000

/** The Go-only settings the check keeps: the store's setting and setSetting. */
export interface Settings {
  readonly setting: (key: string) => Effect.Effect<string | undefined, unknown>
  readonly setSetting: (key: string, value: string) => Effect.Effect<void, unknown>
}

/** What is known, without asking anyone. */
export interface State {
  readonly object: string
  readonly enabled: boolean
  readonly current: string
  readonly latest: string | undefined
  readonly url: string | undefined
  readonly checkedAt: string | undefined
  readonly updateAvailable: boolean
}

/** encoding/json of a State. */
export const stateCodec: J.Codec<State> = J.struct<State>("State", "upgrade.State", {
  object: J.field(J.string),
  enabled: J.field(J.bool),
  current: J.field(J.string),
  latest: J.field(J.ptr(J.string)),
  url: J.field(J.ptr(J.string)),
  checkedAt: J.field(J.ptr(J.string)),
  updateAvailable: J.field(J.bool)
})

const two = (n: number) => String(n).padStart(2, "0")

/** time.Time.UTC().Format(time.RFC3339): whole seconds, "Z". */
export const formatRFC3339 = (d: Date): string =>
  `${String(d.getUTCFullYear()).padStart(4, "0")}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}T${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}Z`

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

/** time.Parse(time.RFC3339, s): milliseconds since the epoch, or undefined. */
export const parseRFC3339 = (s: string): number | undefined => {
  const m = RFC3339.exec(s)
  if (m === null) return undefined
  const [y, mo, d, h, mi, se] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i]))
  if (
    y === undefined ||
    mo === undefined ||
    d === undefined ||
    h === undefined ||
    mi === undefined ||
    se === undefined ||
    mo < 1 ||
    mo > 12 ||
    d < 1 ||
    d > new Date(Date.UTC(y, mo, 0)).getUTCDate() ||
    h > 23 ||
    mi > 59 ||
    se > 59
  ) {
    return undefined
  }
  const frac = m[7] === undefined ? 0 : Math.floor(Number("0" + m[7]) * 1000)
  const zone = m[8] ?? "Z"
  const offset =
    zone === "Z" ? 0 : (zone[0] === "-" ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6)))
  return Date.UTC(y, mo - 1, d, h, mi, se, frac) - offset * 60_000
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** The daily check's state, for a running version. A development build (release false) never checks. */
export class Checker {
  /** The clock (tests). */
  now: () => Date = () => new Date()
  /** How soon and how often it looks at whether a check is due. */
  firstWait: Duration.Input = Duration.minutes(1)
  tick: Duration.Input = Duration.hours(1)

  constructor(
    readonly st: Settings,
    readonly src: Source,
    readonly current: string,
    public release: boolean
  ) {}

  private setting(key: string): Effect.Effect<string> {
    return this.st.setting(key).pipe(
      Effect.map((v) => v ?? ""),
      Effect.orElseSucceed(() => "")
    )
  }

  /** Whether the daily check is on. Anything but an explicit "on" is off. */
  get enabled(): Effect.Effect<boolean> {
    return Effect.map(this.setting(CHECK_KEY), (v) => v === "on")
  }

  /** Turns the daily check on or off. Turning it on does not itself make a request. */
  setEnabled(on: boolean): Effect.Effect<void, unknown> {
    return this.st.setSetting(CHECK_KEY, on ? "on" : "off")
  }

  /** What is stored. It asks nobody. */
  get read(): Effect.Effect<State> {
    const self = this
    return Effect.gen(function* () {
      const optional = (v: string) => (v === "" ? undefined : v)
      const latestTag = yield* self.setting(LATEST_KEY)
      const enabled = yield* self.enabled
      return {
        object: "localbase.update",
        enabled,
        current: self.current,
        latest: optional(latestTag),
        url: optional(yield* self.setting(URL_KEY)),
        checkedAt: optional(yield* self.setting(CHECKED_AT_KEY)),
        updateAvailable: self.release && enabled && compare(self.current, latestTag).newer
      }
    })
  }

  /**
   * Makes the request if the check is on and 24 hours have passed: whether it asked. A failure stays
   * here: it is logged, and the cached answer stands.
   */
  get checkIfDue(): Effect.Effect<boolean> {
    const self = this
    return Effect.gen(function* () {
      if (!self.release || !(yield* self.enabled)) return false
      const at = parseRFC3339(yield* self.setting(CHECKED_AT_KEY))
      if (at !== undefined && self.now().getTime() - at < CHECK_EVERY_MS) return false
      // Recorded first: whatever happens next, it does not ask again for a day.
      const recorded = yield* Effect.result(self.st.setSetting(CHECKED_AT_KEY, formatRFC3339(self.now())))
      if (recorded._tag === "Failure") {
        yield* Effect.logWarning("Could not record the update check.").pipe(
          Effect.annotateLogs({ event: "update.check-failed", error: errorText(recorded.failure) })
        )
        return false
      }
      const answer = yield* Effect.result(latest(self.src, yield* self.setting(ETAG_KEY)))
      if (answer._tag === "Failure") {
        yield* Effect.logInfo("Could not check for a newer version. It will try again tomorrow.").pipe(
          Effect.annotateLogs({ event: "update.check-failed", error: errorText(answer.failure) })
        )
        return true
      }
      const l = answer.success
      if (l.notModified) return true
      // Only a release counts. A runtime package's tag leaves the answer as it was.
      if (!compare("0.0.0", l.tag).known) return true
      for (const [key, value] of [
        [LATEST_KEY, l.tag],
        [URL_KEY, l.url],
        [ETAG_KEY, l.etag]
      ] as const) {
        const r = yield* Effect.result(self.st.setSetting(key, value))
        if (r._tag === "Failure") {
          yield* Effect.logWarning("Could not record the update check.").pipe(
            Effect.annotateLogs({ event: "update.check-failed", error: errorText(r.failure) })
          )
        }
      }
      return true
    }).pipe(Effect.withSpan("upgrade.checkIfDue"))
  }

  /**
   * Looks in the background, so it cannot delay startup or a request: after firstWait, then every
   * tick. It stops when the scope closes.
   */
  get start(): Effect.Effect<void, never, Scope.Scope> {
    const self = this
    const loop = Effect.gen(function* () {
      yield* Effect.sleep(self.firstWait)
      for (;;) {
        yield* self.checkIfDue
        yield* Effect.sleep(self.tick)
      }
    })
    return Effect.asVoid(Effect.forkScoped(loop))
  }
}
