// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which Hugging Face endpoint and token a request uses. */
import { Effect } from "effect"
import { environment, secretOf, valueOf } from "../conf/environment.ts"
import { usable } from "../secrets/envelope.ts"

export const DEFAULT_HF_ENDPOINT = "https://huggingface.co"

/** An endpoint without trailing slashes; the public Hub when empty. */
export const endpointOf = (raw: string): string => raw.replace(/\/+$/, "") || DEFAULT_HF_ENDPOINT

/** HF_ENDPOINT, or the public Hub. */
export const hfEndpoint: Effect.Effect<string> = Effect.map(valueOf(environment.hfEndpoint), endpointOf)

/** The saved token, else HF_TOKEN, else "". */
export const hfToken = (saved = ""): Effect.Effect<string> =>
  usable(saved) !== "" ? Effect.succeed(saved) : secretOf(environment.hfToken)
