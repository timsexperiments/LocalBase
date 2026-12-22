// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which Hugging Face endpoint and token a request uses. */
import { Config, Effect } from "effect"

export const DEFAULT_HF_ENDPOINT = "https://huggingface.co"

/** An endpoint without trailing slashes; the public Hub when empty. */
export const endpointOf = (raw: string): string => raw.replace(/\/+$/, "") || DEFAULT_HF_ENDPOINT

const env = (name: string) => Config.String(name).pipe(Effect.orElseSucceed(() => ""))

/** HF_ENDPOINT, or the public Hub. */
export const hfEndpoint: Effect.Effect<string> = Effect.map(env("HF_ENDPOINT"), endpointOf)

/** The saved token, else HF_TOKEN, else "". */
export const hfToken = (saved = ""): Effect.Effect<string> => (saved !== "" ? Effect.succeed(saved) : env("HF_TOKEN"))
