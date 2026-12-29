// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Everything encrypted in a root, wherever it is kept. */
import { Effect } from "effect"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { errorText } from "../shared/errors.ts"
import { openReadOnlyQuiet } from "../store/handle.ts"
import { secretColumns } from "../store/secrets.ts"
import { isSealed } from "./envelope.ts"
import { secretsInFiles } from "./files.ts"
import { SecretKeyError } from "./keyfile.ts"

export const sealedInRoot = Effect.fnUntraced(function* (rootDir: string) {
  const path = join(rootDir, "local-base.db")
  const columns = !existsSync(path)
    ? []
    : yield* Effect.acquireUseRelease(
        openReadOnlyQuiet(path),
        (st) => secretColumns(st.sql),
        (st) => Effect.ignore(st.close)
      ).pipe(
        Effect.mapError(
          (e) =>
            new SecretKeyError({
              message: `No key was made, because ${path} can't be read to see whether it has one already: ${errorText(e)}`
            })
        )
      )
  return [...columns, ...(yield* secretsInFiles(rootDir))].flatMap(({ value }) => (isSealed(value) ? [value] : []))
})
