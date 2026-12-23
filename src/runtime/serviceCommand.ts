// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The command line for a media backend, chosen by its adapter. */
import { Effect } from "effect"
import { join } from "node:path"
import { BACKEND_KEY_VARIABLE, bearerKey, keyAndSecretPath } from "./access.ts"
import { type CommandContext, installedBinary, type ServiceCommand } from "./command.ts"
import { failure, type RuntimeFailure } from "./errors.ts"
import { sdServerCommand } from "./image.ts"
import type { Life } from "./life.ts"
import { crispasrCommand, type SpeechContext, ttsServerCommand } from "./speech.ts"
import { cpuOnlyBackend, replaceTemplates, type Target, taskOf, weights } from "./target.ts"
import { sdVideoCommand, type VideoContext } from "./video.ts"

export const whisperCommand = (
  c: CommandContext,
  life: Life,
  t: Target,
  host: string,
  port: number,
  file: string
): Effect.Effect<ServiceCommand, RuntimeFailure> =>
  Effect.map(installedBinary(c, life, "whisper-server", t), (bin) => {
    const access = keyAndSecretPath(BACKEND_KEY_VARIABLE)
    const device = cpuOnlyBackend(t.backend) ? ["--no-gpu"] : []
    return {
      name: "whisper-server",
      bin,
      dir: "",
      args: ["--model", file, "--host", host, "--port", String(port), "--request-path", access.basePath, ...device],
      access,
      health: "/health",
      startupMs: 0
    }
  })

export const serviceCommand = (
  c: CommandContext & SpeechContext & VideoContext,
  life: Life,
  t: Target,
  host: string,
  port: number
): Effect.Effect<ServiceCommand, RuntimeFailure> => {
  const d = t.backend
  const m = c.modality
  const w = weights(t)
  const file = typeof w === "string" ? join(t.dir, w) : ""
  switch (d.adapter) {
    case "whisper-server/v1":
      if (m !== "stt") break
      return whisperCommand(c, life, t, host, port, file)
    case "crispasr/v1":
      if (m !== "tts") break
      return crispasrCommand(c, life, t, host, port, file)
    case "tts-server/v1":
      if (m !== "tts") break
      return ttsServerCommand(c, life, t, host, port, file)
    case "sd-server/v1":
      if (m === "video") return sdVideoCommand(c, life, t, host, port)
      if (m !== "image") break
      return sdServerCommand(c, life, t, host, port, file)
    case "process-openai/v1": {
      const l = d.launch
      if (l === undefined) break
      const values = {
        "{model}": file,
        "{model_dir}": t.dir,
        "{host}": host,
        "{port}": String(port),
        "{ctx}": "0",
        "{projector}": ""
      }
      return Effect.succeed({
        name: d.id,
        bin: l.command,
        dir: "",
        args: l.args.map((a) => replaceTemplates(a, values)),
        access: bearerKey(BACKEND_KEY_VARIABLE),
        health: l.healthPath === "" ? "/health" : l.healthPath,
        startupMs: 0
      })
    }
  }
  return Effect.fail(failure(`${d.name} (adapter ${d.adapter}) does not run ${taskOf(m)} models`))
}
