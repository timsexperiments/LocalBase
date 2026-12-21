// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * TestPublishKillHelper: run by TestKilledWhilePublishing as its own process. It imports a model
 * into LB_PUBLISH_ROOT and kills itself at the publishing step LB_PUBLISH_KILL_AT.
 */
import { BunServices } from "@effect/platform-bun"
import { ConfigProvider, Effect, Layer } from "effect"
import { resolve } from "../../../src/acquire/acquire.ts"
import { loadWithFormer } from "../../../src/catalog/catalog.ts"
import { open as openLibrary } from "../../../src/library/library.ts"
import { open as openRoot } from "../../../src/root/root.ts"
import { open as openStore } from "../../../src/store/handle.ts"

const stage = process.env["LB_PUBLISH_KILL_AT"] ?? ""
const dir = process.env["LB_PUBLISH_ROOT"] ?? ""
const source = process.env["LB_PUBLISH_SOURCE"] ?? ""

const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined))

const main = Effect.gen(function* () {
  const r = yield* openRoot(dir)
  const st = yield* openStore(r.db)
  const cat = yield* loadWithFormer()
  const l = yield* openLibrary(r, st, cat, [])
  l.jobs.hooks = {
    publish: (at) => {
      if (at === stage) process.kill(process.pid, "SIGKILL")
    }
  }
  const p = yield* resolve(r.dir, {
    source: `${source}/killed.gguf`,
    allowHttp: true,
    allowPrivate: true,
    confirmed: true,
    id: "killed",
    task: "chat"
  })
  const id = yield* l.startImport(p, "")
  for (;;) {
    const j = l.job(id)
    if (j !== undefined && j.state !== "running") return j
    yield* Effect.sleep(10)
  }
})

const j = await Effect.runPromise(
  main.pipe(Effect.provide(Layer.mergeAll(BunServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env })))))
)
console.error(`still alive after the import ended: ${JSON.stringify(j)}`)
process.exit(1)
