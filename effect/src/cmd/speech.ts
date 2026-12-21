// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `speech` (cmd/localbase/speech.go): speech settings. `speech marking` is the single switch for
 * CrispASR's AI-content marking (watermark, C2PA, spoken disclaimer); it is on unless set to off. A
 * running gateway restarts its speech server on the next request.
 */
import { Effect } from "effect"
import { inputf } from "../cli/cli.ts"
import { SPEECH_MARKING_KEY, speechMarking } from "../runtime/speech.ts"
import { type Cmd, withEnv } from "./common.ts"
import { storeOf } from "./env.ts"

export const speechCommand = (): Cmd => ({
  name: "speech",
  summary: "Speech settings",
  sub: [
    {
      name: "marking",
      summary: "Show or set AI-content marking of synthesized speech (on or off)",
      usage: "[on|off]",
      maxArgs: 1,
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          const v = c.args[0]
          if (v !== undefined) {
            if (v !== "on" && v !== "off") return yield* inputf("marking must be on or off")
            yield* storeOf(e).setSetting(SPEECH_MARKING_KEY, v)
            yield* e.audit.change("speech", v, "setting", "speech-marking")
          }
          const on = yield* speechMarking(storeOf(e))
          if (on) c.info`Speech marking: on (CrispASR adds its AI-content watermark).`
          else {
            c.info`Speech marking: off (CrispASR runs with --accept-marking-responsibility; disclosure is the operator's responsibility).`
          }
          return { marking: on ? "on" : "off" }
        })
      )
    }
  ]
})
