// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Which of several default chat models serves a request that names none. The preferred one wins
 * when it fits; moving back up to it needs spare room at several decisions in a row, so the choice
 * does not flap.
 */
import { Effect } from "effect"
import { AdmissionError } from "../memory/admission.ts"
import { errorText } from "../shared/errors.ts"

export const DEFAULT_DWELL_MS = 30_000
export const UPGRADE_SAMPLES = 3
export const UPGRADE_MARGIN = 1 << 30

export const NOT_INSTALLED = "not installed" as const

/** The effective default chat model. */
export interface DefaultChoice {
  readonly modelId: string
  readonly preferred: string
  /** Why the preferred model is not used, in product words ("" when it is). */
  readonly reason: string
}

export interface ChooserSource {
  /** Why a switch to id would be refused now with margin bytes to spare; undefined when it fits. */
  readonly fits: (id: string, margin: number) => Effect.Effect<unknown>
  readonly busy: () => boolean
  readonly modelName: (id: string) => string
}

const logCause = (err: unknown): string => {
  if (err === undefined) return "settling"
  if (err instanceof AdmissionError) return "insufficient_memory"
  if (err === NOT_INSTALLED) return "not_installed"
  return errorText(err)
}

export class DefaultChooser {
  private list: ReadonlyArray<string> = []
  private current = ""
  private reason = ""
  private since = 0
  private streak = 0
  now: () => number = Date.now

  constructor(private readonly source: ChooserSource) {}

  /**
   * The choice from a preference list of two or more. `decision` marks a decision point (a new
   * conversation, or a request that names no model); otherwise the last choice is reported.
   */
  readonly choose = Effect.fn("llm.defaultModel")(
    { self: this },
    function* (list: ReadonlyArray<string>, decision: boolean): Effect.fn.Return<DefaultChoice> {
      if (this.list.length !== list.length || this.list.some((x, i) => x !== list[i])) {
        this.list = [...list]
        this.current = ""
        this.reason = ""
        this.streak = 0
      }
      const preferred = list[0]!
      const now = this.now()
      const keep =
        this.current !== "" &&
        list.includes(this.current) &&
        (!decision || this.source.busy() || now - this.since < DEFAULT_DWELL_MS)
      if (keep) return { modelId: this.current, preferred, reason: this.reason }
      const previous = this.current
      const [chosen, reason, cause] = yield* this.pick(list, previous)
      if (chosen !== previous) {
        this.since = now
        yield* Effect.logInfo("Default chat model selected.").pipe(
          Effect.annotateLogs({
            event: "model.default-selected",
            preferred_model_id: preferred,
            model_id: chosen,
            previous_model_id: previous,
            reason: cause
          })
        )
      }
      this.current = chosen
      this.reason = reason
      return { modelId: chosen, preferred, reason }
    }
  )

  private readonly pick = Effect.fnUntraced({ self: this }, function* (list: ReadonlyArray<string>, current: string) {
    let first = -1
    const why = new Map<string, unknown>()
    for (const [i, id] of list.entries()) {
      const err = yield* this.source.fits(id, 0)
      if (err === undefined) {
        first = i
        break
      }
      why.set(id, err)
    }
    const at = list.indexOf(current)
    let chosen: string
    if (first < 0) {
      chosen = list[list.length - 1]! // none fits: the last one, with its admission error
      this.streak = 0
    } else if (at < 0 || first >= at) {
      chosen = list[first]!
      this.streak = 0
    } else {
      chosen = current
      if ((yield* this.source.fits(list[first]!, UPGRADE_MARGIN)) !== undefined) this.streak = 0
      else if (++this.streak >= UPGRADE_SAMPLES) {
        chosen = list[first]!
        this.streak = 0
      }
    }
    const preferred = list[0]!
    if (chosen === preferred) return [chosen, "", "fits"] as const
    // It may fit while the upgrade is not settled yet.
    const err = why.get(preferred) ?? (yield* this.source.fits(preferred, UPGRADE_MARGIN))
    return [chosen, this.describe(chosen, preferred, err), logCause(err)] as const
  })

  /** The short reason the UI shows. */
  private describe(chosen: string, preferred: string, err: unknown): string {
    let why = "needs more free memory than is available"
    if (err === undefined) why = "fits again; LocalBase switches back once it has room to spare"
    else if (err === NOT_INSTALLED) why = "is not installed"
    else if (!(err instanceof AdmissionError)) why = `cannot start: ${errorText(err).replace(/\.$/, "")}`
    const name = this.source.modelName
    return `Using ${name(chosen)}: ${name(preferred)} ${why}.`
  }
}
