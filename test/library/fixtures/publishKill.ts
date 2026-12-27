// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Imports a model and kills this process at one step of publishing it. Arguments: root, source, step. */
import { BunServices } from "@effect/platform-bun"
import { Effect } from "effect"
import { resolve } from "../../../src/acquire/acquire.ts"
import { open as openLibrary } from "../../../src/library/library.ts"
import { open as openRoot } from "../../../src/root/root.ts"
import { open as openStore } from "../../../src/store/handle.ts"
import { loadWithFormer } from "../../catalog/former.ts"
import { planOptions } from "./planOptions.ts"

const [dir = "", source = "", step = ""] = process.argv.slice(2)

await Effect.runPromise(
  Effect.gen(function* () {
    const root = yield* openRoot(dir)
    const library = yield* openLibrary(root, yield* openStore(root.db), yield* loadWithFormer(), [])
    library.jobs.hooks = { publish: (at) => void (at === step && process.kill(process.pid, "SIGKILL")) }
    const id = yield* library.startImport(yield* resolve(dir, planOptions(source, "killed")), "")
    while (library.job(id)?.state === "running") yield* Effect.sleep(10)
    console.error(`still alive after the import ended: ${JSON.stringify(library.job(id))}`)
  }).pipe(Effect.provide(BunServices.layer))
)
process.exit(1)
